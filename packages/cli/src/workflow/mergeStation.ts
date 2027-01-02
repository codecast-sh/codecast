// The change flow's Merge station, `cast flow merge` (flows.md FL4). The run
// reaches it only after green CI and a review that said ship, which it reads
// from $run_dir's ci.json and review.json, and it merges only the head CI
// tested, and only when the reviewer read that head (or the station's own
// rebase of it). It stamps the run cleared by its own graph: the server
// accepts that only on what it recorded itself, CI's green and the reviewer's
// ship on that head, and a person's Ship when the change edits CI
// (orgLineMerge.clearForMerge). Then it asks whether the merge is authorized,
// never merging with --admin.
//
// Holding the repository's lease across machines (land/repoLease.ts), which
// the server grants in the order stations asked, so merges land one at a time,
// each rebased on the one before, and then the checkout's merge lock
// (mergeScratch.ts), it rebases the head onto the default branch in a
// worktree of its own (a
// conflict only in files .codecast/generated.toml lists is resolved here: the
// default branch's side, then their generators, generatedFiles.ts, and the
// result goes back to CI as a recorded rebase), sends
// it back to CI when the default branch changed the same files since CI and a
// model judges the two diffs interact, runs the before-merge deploy steps that
// the default branch's own line profile names (codecast: convex, from a tree
// that holds origin/main), squash-merges, and prints the merge commit only once
// origin's default branch holds it. Production never keeps a backend the
// default branch does not hold: a step whose paths the landed commit reads
// differently from what it deployed goes out again from main, and so does every
// step that went out before a failure that merged nothing.
//
//   exit 0  merged: $run_dir/merge.json is {sha, pr, url}; the last line is the sha
//   exit 1  conflict, or a change that would set the default branch's recent work back: the last line names the
//           files and the default branch's commits
//   exit 2  refused (or the station crashed): the last line says why, and what a step left deployed
//   exit 3  retest: CI tested another head, or the default branch's changes interact with the change
//   exit 4  still in line for the repository's lease after LEASE_LINE_MS, or (landing gate on) the CI pool gave no verdict
//           and the lease went to the next in line, or the default branch could not be fetched (three visits at most):
//           nothing landed, the place in line is kept in $run_dir for the graph
//   exit 5  handed to the role behind the run, whose merge is off by design: the last line names the role
//   exit 7  (no pull request) with the landing gate on, a quick test (quickTests.ts) or CI twice (landingCi.ts) red, or a
//           red marker a batch ahead in line left for this landing (landBatch.ts): the last line is the brief, also a blocker
//   exit 8  (no pull request) no ship verdict covers the commit to land (directReview.ts)
//
// Straight before the push or the merge it asks the server once more whether each run it lands may still land
// (landingAsk.ts), which also holds off a Drop until the station ends. A batch goes again without a run that may not.
//
// With no pull request (`cast ship land`, a direct repository's ship command, flows.md FL4) the same station lands
// the run's checked and reviewed commit straight onto the default branch: no PR, no ci.json, no merge authority (the
// graph reaches Land only on the check's pass and the reviewer's approve, and the command is the default branch's
// own). The lease, the rebase and the before-merge steps are the same; the merge is a fast-forward push. With the
// landing gate off, exit 3 there means the default branch moved in a way the change must be checked against again; on,
// CI on the tree that lands judges that instead, along with a regenerated tree and the steps that deploy nothing.
//
// A landing that waits in line leaves its head on land/<runId> and a note naming it on its place, and while it waits it
// looks for its Codecast-Run trailer on the default branch (a holder ahead landed it in its batch: exit 0, merge.json
// names that commit, and no before-merge step runs here) and for a red marker on land-red/<runId> (exit 7). Every
// commit Land pushes carries the trailer on its last commit, added at the rebase (landBatch.ts).

import { GIT_PUSH } from "../gitPush.js";
import * as fs from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { onStepSignal, stopThenRelease } from "../land/stepGroups.js";
import type { EventEmitter } from "node:events";
import { defaultExec, fetchOrigin, isMerged, mergePullRequest, setBackLine, type Exec, type Wait } from "../lineMerge.js";
import { deploysFor, runShell, shipKeyRefusal, shipSpec, type Log } from "../land/shipCheckout.js";
import type { ShipDeployStep } from "../workspace/types.js";
import { readFrozenChange } from "./flowChangeFile";
import { uncommittedContents } from "./uncommittedContents.js";
import { takeTurn } from "../land/passTurn.js";
import { LEASE_LINE_MS, LeaseLineWait, LeftLine, holdRepoLease, keepPlaceIn, leaseAccessRefused, leaseHolder, leaseRouteMissing, takeKeptPlace, type RepoLease } from "../land/repoLease.js";
import { landPlace } from "./landPlace";
import { holdExit, landedAs, mainCheckout, noteLanded, treeOwnsExit, noteRestoring, stopSteps, takeMergeLock, trackStep, treeAfterKill, treeWithRetries, type ScratchTree, watchStationSteps, type StepTiming } from "./mergeScratch";
import { recordRebase } from "./rebaseRecord";
import { pushDefaultBranch } from "./landPush";
import { GENERATED_FILE, generatorsFor, readGenerators, writtenBy } from "./generatedFiles";
import { conflictBeforeTree, conflictLine, rebaseOnto } from "./rebaseOnto";
import { diffsInteract } from "./diffsInteract";
import { clearDirect } from "./directReview";
import { clearPullRequest } from "./pullReview";
import { landingMarks } from "./landingAsk";
import { stationRef } from "./runNoteCmd";
import type { LandingCiArgs } from "./landingCi";
import { gateCameOn, judgeLanding, landingRound } from "./landSplit";
import { readGate } from "./landingCi";
import type { CheckCi } from "./checkCi";
import { fetchFailed } from "./fetchVisits.js";
import { asAsked, judgeInLine, nextBatchCi, type Train } from "./trainCi";
import { dropEarly, earlyRed, earlyRun } from "./earlyCi";
import { noteCommand } from "./runNoteCmd";
import { LANDING_HOLDER, RUN_TRAILER, batchPass, batchWithdrawn, nameTop, runName, testedWaits, waitingLanding, withRunTrailer, type LineOutcome, type OwnCi, type ShipPassBatch, type StackedMate } from "./landBatch";

export type MergeStationResult = { code: 0 | 1 | 2 | 3 | 4 | 5 | 7 | 8; line: string };

export type MergeStationArgs = StepTiming & {
  /** The run has a change, and so its own review verdict: a direct landing asks what it covers. */
  stamped?: boolean;
  /** The run's checkout: the repository whose land place (landPlace.ts) the station works in. */
  cwd: string;
  /** The pull request that merges; null lands `head` straight onto `into` with no pull request. */
  pr: number | null;
  /** With no pull request: the commit the run checked and its reviewer passed. */
  head?: string;
  /** With no pull request: a command printing the GitHub App token that pushes the default branch (landPush.ts). */
  pushTokenCommand?: string | null;
  branch: string;
  runDir: string;
  runId: string;
  into: string;
  /** owner/name on GitHub, for the lease and the deploy record. */
  repository?: string | null;
  /** The CLI's authenticated call; throws with the server's words when it refuses. */
  post: (path: string, body: Record<string, unknown>) => Promise<any>;
  exec?: Exec;
  runStep?: typeof runShell;
  scratch?: (repo: string, at: string) => Promise<ScratchTree>;
  wait?: Wait;
  /** How long a station that lost its lease after a deploy waits to take it back and restore main (default 15 min). */
  leaseWaitMs?: number;
  /** How long it waits in line for the lease before exit 4 (default LEASE_LINE_MS). */
  leaseLineMs?: number;
  /** Where SIGINT/SIGTERM arrive (default the process), and how the station then exits (default process.exit). */
  signals?: EventEmitter;
  exit?: (code: number) => void;
  log?: Log;
  /** The landing gate's clock and wait, for tests (landingCi.ts). */
  landingCi?: Pick<LandingCiArgs, "sleep" | "now" | "budgetMs">;
  /** How often a Land waiting in line asks the line, and looks on origin for its landing or a red marker (landBatch.ts), for tests. */
  line?: { pollMs?: number; checkMs?: number };
};

/** A before-merge step this slow logs what it printed. */
const SLOW_STEP_S = 180;
const LEASE_WAIT_MS = 15 * 60_000;
/** The token of a place in line a station gave up waiting in (exit 4), in $run_dir: the next visit asks with it. */
const LINE_TOKEN_FILE = "merge-lease-token";

type Outcome = { step: ShipDeployStep; ok: boolean; sha: string; output?: string };

const ROUNDS = 3;
/** A file whose change means the tree's installed dependencies are stale. */
const DEPENDENCY_FILE = /(^|\/)(package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/;

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
export const tail = (text: string) => lines(text).slice(-5).join(" | ");
export const short = (sha: string) => sha.slice(0, 10);
export const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The station, with any crash turned into a refusal: the graph reads exit 1 as a rebase conflict, and bun exits 1
 *  on an uncaught error, which would brief the change's session to resolve a conflict that is not there. */
export async function runMergeStation(args: MergeStationArgs): Promise<MergeStationResult> {
  noteLanded(null);
  const afterLease: Array<() => Promise<void>> = [], atEnd: Array<() => Promise<void>> = [];
  try {
    const r = await mergeStation(args, afterLease, atEnd);
    if (args.pr === null && (r.code === 0 || r.code === 7)) dropEarly({ exec: args.exec ?? defaultExec, at: args.cwd, runId: args.runId });
    return r;
  } catch (err) {
    const first = (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).split("\n")[0];
    return { code: 2, line: `station crashed: ${first}` };
  } finally {
    // What a landing leaves for later (the guarded-path notices) runs once the station let the repository lease go.
    for (const run of [...atEnd, ...afterLease]) await run().catch(() => {});
  }
}

/** The before-merge steps as the default branch's own line profile names them at `onto`: a change never decides
 *  its own deploys by editing them. A [ship] key this cast does not read refuses: it may be a misspelled deploy table,
 *  and merging without its steps would land a client before its backend. */
function mainSteps(exec: Exec, at: string, onto: string): { steps: ShipDeployStep[]; refused: string | null } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "merge-profile-"));
  try {
    fs.mkdirSync(path.join(dir, ".codecast"));
    for (const file of ["workspace.toml", "deploy.toml"]) {
      const r = exec("git", ["show", `${onto}:.codecast/${file}`], at);
      if (r.status === 0) fs.writeFileSync(path.join(dir, ".codecast", file), r.stdout);
    }
    const spec = shipSpec(dir);
    const refused = shipKeyRefusal(spec);
    return { steps: refused ? [] : spec.deploy.filter((s) => s.stage === "before_push"), refused };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function mergeStation(args: MergeStationArgs, afterLease: Array<() => Promise<void>>, atEnd: Array<() => Promise<void>>): Promise<MergeStationResult> {
  const exec = args.exec ?? defaultExec;
  const log = args.log ?? (() => {});
  const { pr, branch, into, runDir } = args;
  const git = (cwd: string, ...a: string[]) => exec("git", a, cwd);
  const refuse = (line: string): MergeStationResult => ({ code: 2, line });

  // What cleared the run to get here: a pull request's green CI and recorded review, or, with none, the graph itself.
  const cleared = pr === null ? await clearDirect(args, exec) : await clearPullRequest(args, exec, pr);
  if ("code" in cleared) return cleared;
  const { head, url, merged, ci, confirm } = cleared;

  // A merge an earlier attempt made whose station ended before it said so: what landed, and its deploys again.
  let already: string | null = null;
  if (merged && pr === null) {
    // Already on the default branch: an earlier Land pushed it and ended before it said so. Its before-merge steps went
    // out before that push, from a tree that held it.
    writeMergeJson(args, url, head);
    return { code: 0, line: head };
  }
  if (cleared.landed) {
    already = cleared.landed;
    writeMergeJson(args, url, already);
  }
  const first = git(args.cwd, "rev-parse", `origin/${into}`).stdout.trim();
  const fork = already ? "" : git(args.cwd, "merge-base", head, first).stdout.trim();
  // What CI tested against. A sha this checkout cannot place on the default branch reads as the fork point.
  const claimed = typeof ci?.tested_main_sha === "string" ? ci.tested_main_sha : "";
  const tested = claimed && git(args.cwd, "merge-base", "--is-ancestor", claimed, first).status === 0 ? claimed : fork;

  const repo = mainCheckout(args.cwd);
  // The repository's lease across machines, from before the rebase through the landed sha: merges land one at a time
  // in the order they asked, each rebased on the last, and no other station's or ship checkout's deploy lands between
  // this one's deploy and its merge. Taken before the checkout's lock, so a station's place in line is its arrival.
  // The wait has a budget of its own (exit 4): a long line spent the station's timeout, and the runner killed a
  // station granted the lease late in the middle of its deploy. The graph runs it again with the place this one kept.
  // The change flow's Merge timeout is this budget plus the hour the merge itself had.
  const tokenFile = path.join(runDir, LINE_TOKEN_FILE);
  const kept = takeKeptPlace(tokenFile);
  // CI on the change while it waits in line (landBatch.ts), on top of the landings ahead of it and by itself (trainCi.ts
  // judgeInLine). Its red brief goes on the change here, as a holder's does.
  const trains: Train[] = [];
  const asked = pr === null && args.repository && !already ? earlyRun({ exec, at: args.cwd, into, runId: args.runId, head }) : null;
  const brief = (r: CheckCi | null) => { const on = stationRef(); if (r?.verdict === "red" && on) exec("cast", noteCommand(on, r.line, "blocker"), args.cwd); return r; };
  const ownCi = async (stopped: AbortSignal): Promise<OwnCi> => {
    const repository = args.repository!;
    const gate = await readGate(args.post, repository);
    if ("refused" in gate || !gate.on) return { verdict: "none", line: "refused" in gate ? gate.refused : `${repository}'s landing gate is off, so CI is not asked about the change while it waits` };
    const found = await judgeInLine({ post: args.post, repository, exec, at: args.cwd, into, runId: args.runId, head, onto: first, runner: gate.name, stopped, trains, early: asked, sleep: args.landingCi?.sleep ?? Bun.sleep, log });
    const said = (r: CheckCi | null) => (stopped.aborted ? r : brief(r));
    said(found);
    return found.rest ? { ...found, rest: found.rest.then(said) } : found;
  };
  /** Whether CI runs on the very tree its turn would land. */
  const onTrain = () => { const main = trains.length ? git(args.cwd, "ls-remote", "origin", `refs/heads/${into}`).stdout.split(/\s/)[0] : ""; return trains.some((t) => t.below === main); };
  // A landing that waits in line leaves its head for the holder to land in its batch, and watches for that (landBatch.ts).
  const next = pr === null && args.repository ? nextBatchCi({ post: args.post, repository: args.repository, exec, at: args.cwd, into, runId: args.runId, head, log,
    runner: () => readGate(args.post, args.repository!).then((g) => ("refused" in g || !g.on ? undefined : g.name)) }) : null;
  if (next) atEnd.push(next.drop);
  const line = pr === null && args.repository ? waitingLanding({ exec, cwd: args.cwd, runId: args.runId, into, head, task: stationRef(), log, ...(args.line?.checkMs !== undefined ? { checkMs: args.line.checkMs } : {}), ownCi, answered: next?.look }) : null;
  let named = false; // whether origin may hold the commit this turn lands (landBatch.ts nameTop)
  const stopping = new AbortController(), stepWatch = watchStationSteps(runDir);
  let holding: Promise<RepoLease> | null = null;
  // The runs told they may land (changes.md CH10, rules 8 and 9). Taken back under the lease, which is what lets a holder speak for its batch.
  const marks = landingMarks(args.post);
  const offSignals = stopOnSignal(args, stopping, async () => { await marks.release(); await holding?.then((l) => l.release(), () => {}); if (named) nameTop(exec, args.cwd, args.runId, null, log); line?.cleanup(); await line?.stopTesting(); await next?.drop(); });
  let lease: RepoLease = { assertHeld: async () => true, retake: async () => true, release: async () => {}, park: async () => null };
  // Why the merge goes on without the lease: the server will not lease this repository to the run's workspace (a
  // personal one with no GitHub App, published checkout or deploy targets for it), has no lease at all, or the
  // checkout's origin names no GitHub repository to lease (an SSH host alias such as git@github-work:o/r). The lease
  // orders deploys, so such a merge goes on only when it sends none; one with a before-merge step still refuses.
  let unleased: string | null = null;
  // How a wait ended that a batch ahead decided: landed in it, its before-merge steps the holder's to run, or red in it.
  const settle = async (o: LineOutcome): Promise<MergeStationResult> => {
    await line?.stopTesting();
    offSignals();
    if ("red" in o) return { code: 7, line: o.red };
    log(`${short(head)} is on ${into} already, as ${short(o.landed)}, carried there with its run's trailer: its before-merge steps went out before that push`);
    const landedUrl = commitUrl(args.repository, o.landed);
    writeMergeJson(args, landedUrl, o.landed);
    return await recordLanded(args, afterLease, landedUrl, o.landed, [], { from: o.from });
  };
  const holder = leaseHolder(`${pr === null ? `${LANDING_HOLDER}${short(head)}` : `the merge of PR #${pr}`} (run ${args.runId})`);
  // Landed or red while this run was not in line (an earlier visit that kept its place, a Land that pushed and died).
  // The place an earlier visit kept is given up first, or parked for the fix of a red one: no one behind waits on it.
  // So is one CI turned red while its review ran (earlyCi.ts): it goes back now, not after its wait.
  const found = line?.check(true) ?? null;
  const red = asked && !found ? brief(await earlyRed({ repository: args.repository!, runId: args.runId, exec, at: args.cwd, into, post: args.post, early: asked, log })) : null;
  const before = found ?? (red ? { red: red.line } : null);
  if (before) {
    if (kept && args.repository) keepPlaceIn(tokenFile, await args.post("/cli/repo-lease", { repository: args.repository, op: "red" in before ? "park" : "release", token: kept, holder, run_id: args.runId }).then((r) => (r?.parked ? { token: kept } : null), () => null));
    line?.cleanup();
    return await settle(before);
  }
  const conflict = () => (already ? null : conflictBeforeTree(exec, repo, { branch, into, head }, args.wait));
  const early = kept ? null : conflict();
  if (early) { offSignals(); line?.cleanup(); return { code: 1, line: early }; }
  if (!args.repository) unleased = "no GitHub repository is named for this checkout's origin";
  else {
    const lineUntil = Date.now() + (args.leaseLineMs ?? LEASE_LINE_MS);
    const repository = args.repository;
    const take = (token?: string) => holding = holdRepoLease(args.post, { repository, holder, runId: args.runId, log, signal: stopping.signal, waitMs: Math.max(0, lineUntil - Date.now()), keepPlace: true, ...(token ? { token } : {}), ...(line ? { whileWaiting: line.whileWaiting } : {}), ...(args.line?.pollMs ? { pollMs: args.line.pollMs } : {}), progress: stepWatch.progress, onStalled: stepWatch.onStalled, onLost: stepWatch.onLost, ...(args.stallMs ? { stallMs: args.stallMs } : {}), ...(args.renewMs ? { renewMs: args.renewMs } : {}) });
    try {
      const wait = args.landingCi?.sleep ?? Bun.sleep;
      const stopped = new Promise<void>((over) => stopping.signal.addEventListener("abort", () => over(), { once: true }));
      lease = await takeTurn({
        // Tested as the very tree its turn would land, it keeps its turn: those behind are tested on top of it.
        take, testing: () => !!line?.testing() && !onTrain(), testedWaits: () => testedWaits(args.post, repository),
        keep: (place) => (place ? keepPlaceIn(tokenFile, place) : fs.rmSync(tokenFile, { force: true })),
        until: lineUntil, now: Date.now, sleep: (ms) => Promise.race([stopped, wait(ms)]), signal: stopping.signal, log,
      }, kept);
    }
    catch (err) {
      if (err instanceof LeaseLineWait) {
        // Its place is kept, and land/<runId> with it: the next visit asks in the same place with the same head.
        await line?.stopTesting();
        offSignals();
        keepPlaceIn(tokenFile, err);
        return { code: 4, line: `${err.message}; nothing was done, and the run asks again in the same place` };
      }
      line?.cleanup();
      const decided = err instanceof LeftLine ? line?.outcome() : null;
      if (err instanceof LeftLine) keepPlaceIn(tokenFile, err.kept);
      if (decided) return await settle(decided);
      if (!leaseAccessRefused(err, args.repository) && !leaseRouteMissing(err)) {
        offSignals();
        return refuse(`could not take the lease on ${args.repository}'s deploys: ${message(err)}`);
      }
      unleased = message(err);
    }
    // Held: no holder takes it from the line any more. One that took it in the last look's interval landed it already.
    if (!unleased) {
      line?.cleanup();
      const late = line?.waited() ? line.check(true) : null;
      if (late) { "red" in late ? keepPlaceIn(tokenFile, await lease.park()) : await lease.release(); return await settle(late); }
      const now = conflict();
      if (now) {
        // The session rebases it and the run comes back to Land: in the place it had, not behind everyone who came since.
        keepPlaceIn(tokenFile, await lease.park());
        offSignals(); return { code: 1, line: now };
      }
    }
  }
  const needsLease = (steps: ShipDeployStep[]) => `${steps.map((s) => s.name).join(", ")} must go out before the merge, and only under the lease on ${args.repository ?? "the repository"}'s deploys, which could not be taken: ${unleased}`;
  // The checkout's lock still matters under the lease: a lease lost without its holder dying (a laptop asleep past it)
  // goes to the next in line, and two stations of one checkout must still never deploy at once.
  let unlock: () => void;
  try { unlock = await takeMergeLock(args.cwd, log); } catch (err) { await lease.release(); offSignals(); throw err; }
  // The steps that went out and the tree each deployed: a failure after one sends them again from main.
  const deployed = new Map<string, { step: ShipDeployStep; tip: string }>();
  let tree: ScratchTree | null = null, stray = false, back = false; // stray: what a killed step started still runs; back: the change is fixed or rebased, and comes again in its place
  const leaseHeld = () => lease.assertHeld();
  const lostLease = (before: string, during = false) => stepWatch.lostLine(args.repository, before, during);
  try {
    const makeTree = (from: string) => treeWithRetries(() => (args.scratch ?? landPlace({ log, park: `origin/${into}` }))(repo, from), "to rebase in", log, args.wait);
    const made = await makeTree(already ?? head);
    if ("error" in made) return refuse(made.error);
    tree = made;
    let work = tree, at = work.path;
    const runStep = args.runStep ?? runShell;
    const latest = () => {
      const r = fetchOrigin(exec, at, [into], args.wait);
      if (r.status === 0) return git(at, "rev-parse", `origin/${into}`).stdout.trim();
      log(`git fetch origin ${into} failed: ${tail(r.stderr)}`);
      return null;
    };
    let setUpFrom = "";
    /** Send `steps` from the default branch as it is now (a superset of anything landed), setting the tree up again
     *  when its dependencies changed since it was set up. */
    const sendFromMain = async (steps: ShipDeployStep[], from: string): Promise<{ sha: string; outcomes: Outcome[] }> => {
      const fresh = latest();
      if (!fresh) return { sha: from, outcomes: steps.map((step) => ({ step, ok: false, sha: from, output: `git fetch origin ${into} failed` })) };
      git(at, "checkout", "-q", "--detach", fresh);
      await work.setup(!!setUpFrom && lines(git(at, "diff", "--name-only", setUpFrom, fresh).stdout).some((f) => DEPENDENCY_FILE.test(f)));
      setUpFrom = fresh;
      const outcomes: Outcome[] = [];
      for (const step of steps) {
        log(`${step.name} from ${into} at ${short(fresh)}: ${step.run}`);
        const r = await stepWatch.run(step.name, (env, onChild) => runStep(step.run, at, log, { CAST_SHIP_BASE: from, CAST_SHIP_TIP: fresh, ...env }, onChild));
        outcomes.push({ step, ok: r.code === 0, sha: fresh, ...(r.code ? { output: r.output } : {}) });
      }
      return { sha: fresh, outcomes };
    };
    // Any non-zero exit after a step went out: nothing merged, so production must not keep a backend main lacks.
    // Under the lease (taken back if it lapsed), each such step goes out again from main; otherwise the line says
    // exactly what is deployed.
    const fail = async (code: 1 | 2 | 3 | 4 | 7, line: string): Promise<MergeStationResult> => {
      back = code === 1 || code === 3 || code === 7;
      if (!deployed.size) return { code, line };
      const out = [...deployed.values()];
      const where = out.map((d) => `${d.step.target ?? d.step.name} is deployed at ${short(d.tip)}`).join(", ");
      // A lease lost mid-deploy may mean another holder deployed over this one meanwhile: wait for it back (it lapses
      // within ten minutes of its holder's last renewal), then send main, which holds whatever that holder merged.
      if (!(await leaseHeld())) {
        log(`the lease on ${args.repository}'s deploys was lost after a step went out; waiting for it to send ${into} again`);
        if (!(await lease.retake(args.leaseWaitMs ?? LEASE_WAIT_MS))) return { code, line: `${line}; ${where} but nothing merged, and the lease on ${args.repository}'s deploys could not be taken back, so it was not sent again from ${into}` };
      }
      noteRestoring(`sending ${out.map((d) => d.step.name).join(", ")} again from ${into} after a failure that merged nothing`);
      const sent = await sendFromMain(out.map((d) => d.step), out[0].tip);
      noteRestoring(null);
      await recordDeploys(args, url, sent.outcomes, log);
      const bad = sent.outcomes.filter((o) => !o.ok);
      const names = out.map((d) => d.step.target ?? d.step.name).join(", ");
      if (!bad.length) return { code, line: `${line}; nothing merged, so ${names} went out again from ${into} at ${short(sent.sha)}` };
      return { code, line: `${line}; nothing merged, and ${bad.map((o) => o.step.name).join(", ")} failed to go out again from ${into} at ${short(sent.sha)} (${tail(bad[0].output ?? "")}): ${where}` };
    };

    // A merge already landed: the steps its files call for, and any this station sent out before it knew, go out from
    // main, which holds it.
    const goOnFrom = async (sha: string): Promise<MergeStationResult> => {
      const fresh = latest();
      if (!fresh) return refuse(`merged as ${short(sha)}, but git fetch origin ${into} failed, so its before-merge deploys were not checked`);
      const files = lines(git(at, "diff-tree", "-r", "--name-only", "--no-commit-id", "--no-renames", `${sha}^`, sha).stdout);
      const main = mainSteps(exec, at, fresh);
      if (main.refused) return refuse(`merged as ${short(sha)}, but its before-merge deploys were not checked: ${main.refused}`);
      const due = deploysFor(main.steps, files);
      const steps = [...due, ...[...deployed.values()].map((d) => d.step).filter((s) => !due.some((x) => x.name === s.name))];
      if (steps.length && unleased) return refuse(`merged as ${short(sha)}, but ${needsLease(steps)}`);
      const sent = steps.length ? await sendFromMain(steps, sha) : null;
      return await recordLanded(args, afterLease, url, sha, sent?.outcomes ?? [], { from: `${sha}^` });
    };
    if (already) return await goOnFrom(already);
    /** A person merged the pull request while this station waited or worked: cleared again as merged, it goes on from there. Null when nobody did. */
    const mergedMeanwhile = async (): Promise<MergeStationResult | null> => {
      if (pr === null || !isMerged(exec, args.cwd, String(pr))) return null;
      const found = await clearPullRequest(args, exec, pr);
      if ("code" in found || !found.landed) return null;
      log(`pull request #${pr} was merged as ${short(found.landed)} while this waited`);
      writeMergeJson(args, url, found.landed);
      return await goOnFrom(found.landed);
    };

    let tip = head;
    let pushedDirect = "";
    let landedOnto = "";
    let carried: StackedMate[] = []; // the landings that went with this one (landBatch.ts), for the deploy record
    const refused = new Set<string>(); // the mates told they may not land
    /** Asks for this run and each one it carries: this one's no, or "rebuild" when a mate's no takes it out of the batch. */
    const mayAllLand = async (mates: StackedMate[]): Promise<{ no: string } | "rebuild" | null> => {
      const no = await marks.ask({ run: args.runId, sha: head, confirm });
      if (no) return { no };
      for (const { mate } of mates) {
        const held = await marks.ask({ run: mate.run, sha: mate.sha });
        if (held) { refused.add(mate.run); log(`${runName(mate.run, mate.task)} stays out of the batch: ${held}`); }
      }
      return mates.some((b) => refused.has(b.mate.run)) ? "rebuild" : null;
    };
    const mayNot = async (no: string) => (await mergedMeanwhile()) ?? (await fail(2, `${no}, so nothing of it lands`));
    rounds: for (let round = 1; ; round++) {
      await marks.release();
      if (round > ROUNDS) return await fail(2, `${into} kept moving under the before-merge steps for ${ROUNDS} rounds`);
      const onto = latest();
      // With the landing gate on, CI on the tree that lands replaces the judge, the regenerated recheck and checks.
      const turn = await landingRound({ pr, post: args.post, repository: args.repository, runDir });
      if ("code" in turn) return await fail(turn.code, turn.line);
      const { gate } = turn, gated = gate?.on === true;
      if (!onto) {
        const failed = fetchFailed(runDir, into);
        const r = await fail(failed.code, failed.line);
        back = failed.code === 4;
        return r;
      }
      // A before-merge step of an earlier round may have rewritten tracked files it never commits (a deploy's
      // codegen): the change is its committed tip, and this tree is the station's own, so they are put back before
      // the rebase, which refuses a tree with unstaged changes.
      if (round > 1) {
        const left = lines(git(at, "diff", "--name-only", "HEAD").stdout);
        if (left.length) {
          log(`put back what the last round's steps left changed (${left.slice(0, 5).join(", ")}${left.length > 5 ? ", …" : ""}) before going onto ${into} again`);
          git(at, "reset", "-q", "--hard", "HEAD");
        }
        // The last round's batch was checked out on top of the change: this round goes onto main from the change alone.
        if (git(at, "rev-parse", "HEAD").stdout.trim() !== tip) git(at, "checkout", "-q", "--detach", tip);
      }
      const generated = readGenerators(exec, at, onto);
      if (generated.error) log(`${generated.error}: a conflict in generated files goes to the change's session`);
      const rebased = rebaseOnto(exec, at, repo, onto, generated.generators);
      if ("conflicted" in rebased) {
        // The change's own commits do not replay over the squash GitHub made of them.
        const gone = await mergedMeanwhile();
        if (gone) return gone;
        return await fail(1, conflictLine(exec, at, { branch, into, head: "HEAD", onto, files: rebased.conflicted }));
      }
      if ("reason" in rebased) return await fail(2, rebased.reason);
      if (rebased.taken.length) {
        // Conflicts only in files a generator writes: main's side was taken, and the generators write them anew
        // over the rebased tree, so the change's session is not sent to resolve what no one should edit by hand.
        const gens = generatorsFor(generated.generators, rebased.taken)!;
        log(`${branch} conflicts with ${into} only in generated files (${rebased.taken.join(", ")}): took ${into}'s side; regenerating with ${gens.map((g) => g.run).join(", ")}`);
        await work.setup();
        setUpFrom ||= rebased.sha;
        // What setup itself left uncommitted (an install rewriting a lockfile, say) is not the generators' doing.
        const before = uncommittedContents(exec, at);
        for (const g of gens) {
          const r = await runStep(g.run, at, log, {}, trackStep);
          if (r.code !== 0) return await fail(1, `${branch} conflicts with ${into} in ${rebased.taken.join(", ")}, and their generator failed on the rebased tree (${g.run}, exit ${r.code}): ${tail(r.output) || "no output"}`);
        }
        const moved = git(at, "rev-parse", "HEAD").stdout.trim();
        if (moved !== rebased.sha) return await fail(2, `regenerating ${rebased.taken.join(", ")} moved the tree off the rebased ${short(rebased.sha)} to ${short(moved)}: a generator must only write files`);
        const after = uncommittedContents(exec, at);
        const written = [...new Set([...before.keys(), ...after.keys()])].filter((f) => before.get(f) !== after.get(f));
        const stray = written.filter((f) => !writtenBy(gens, f));
        if (stray.length) return await fail(2, `regenerating ${rebased.taken.join(", ")} changed files ${GENERATED_FILE} does not list for its generators: ${stray.slice(0, 5).join(", ")}`);
        if (written.length) {
          git(at, "add", "-A", "--", ...written.map((f) => `:(literal)${f}`));
          const commit = git(at, "commit", "-q", "--no-verify", "-m", `Regenerate ${rebased.taken.join(", ")} on ${into}`);
          if (commit.status !== 0) return await fail(2, `the regenerated ${rebased.taken.join(", ")} could not be committed: ${tail(commit.stderr || commit.stdout)}`);
        }
      }
      tip = git(at, "rev-parse", "HEAD").stdout.trim();
      if (tip !== head) log(`rebased ${short(head)} onto ${into} at ${short(onto)}: ${short(tip)}`);
      // A change that sets main's recent work back was built on a stale tree: the conflict route, since the change's
      // session rebuilds it on main as well as anyone could.
      const undone = setBackLine(exec, at, { branch, into, onto, tip });
      if (undone) return await fail(1, undone);
      if (rebased.taken.length && gated) log(`${branch} conflicted with ${into} only in generated files (${rebased.taken.join(", ")}), regenerated at ${short(tip)}; the landing CI judges it`);
      else if (rebased.taken.length) {
        // Generator output over both sides' sources is a tree CI never ran and no review read, so it never merges
        // from here: it goes back to CI as a recorded rebase of the head, recorded before the push so origin never
        // holds it unrecorded. The reviewer's verdict covers it (rebaseRecord.isRebaseOf accepts a rebase that differs
        // from the plain merge only in files the generated list names), and the next Merge merges it once CI is green.
        // With no pull request there is no branch to test it on: the run rebases and checks the change again.
        const why = `${branch} conflicted with ${into} only in generated files (${rebased.taken.join(", ")}), regenerated at ${short(tip)}`;
        if (pr === null) return await fail(3, `${why}; the change goes onto ${into} and is checked again`);
        try { await recordRebase({ post: args.post, runId: args.runId, runDir, from: head, to: tip }); }
        catch (err) { return await fail(2, `${why}, but the rebase could not be recorded: ${message(err)}`); }
        const push = git(at, ...GIT_PUSH, `--force-with-lease=refs/heads/${branch}:${head}`, "origin", `${tip}:refs/heads/${branch}`);
        if (push.status !== 0) return await fail(2, `${why}, but the rebased branch could not be pushed: ${tail(push.stderr)}`);
        return await fail(3, `${why}; pushed ${branch} rebased at ${short(tip)} to test again`);
      }
      // The run on the change's last commit (landBatch.ts), before CI and the steps, so the commit CI passed is the one that
      // lands and the run knows it on main whoever pushes it. `unmarked` is the same tree on the same parent, whose pass
      // still counts. A change with nothing left of its own once rebased gets none: HEAD is the default branch's tip.
      let unmarked: string | undefined;
      if (pr === null && tip !== onto) {
        const marked = withRunTrailer(exec, at, args.runId);
        if ("failed" in marked) return await fail(2, `the ${RUN_TRAILER} trailer could not be put on ${short(tip)}: ${marked.failed}`);
        if (marked.sha !== tip) unmarked = tip;
        tip = asAsked({ exec, at, early: asked, onto, tip: marked.sha });
        if (tip !== marked.sha && git(at, "checkout", "-q", "--detach", tip).status !== 0) tip = marked.sha;
      }
      const files = lines(git(at, "diff", "--name-only", "--no-renames", onto, tip).stdout);

      if (tested !== onto && !gated) {
        const moved = new Set(lines(git(at, "diff", "--name-only", "--no-renames", tested, onto).stdout));
        const overlap = files.filter((f) => moved.has(f));
        if (overlap.length) {
          const shared = overlap.map((f) => `:(literal)${f}`);
          const verdict = await diffsInteract(args, { files: overlap, main: git(at, "diff", tested, onto, "--", ...shared).stdout, change: git(at, "diff", onto, tip, "--", ...shared).stdout });
          const said = "error" in verdict ? `the model could not be asked (${verdict.error})` : verdict.interact ? `a model judged they interact: ${verdict.why}` : null;
          if (said && pr === null) return await fail(3, `${into} changed ${overlap.join(", ")} since the change was checked on ${short(tested)} and ${said}; the change goes onto ${into} and is checked again`);
          if (said) {
            // The review that covers this head covers its rebase: recorded where the server and the PR station read
            // it, before the push that the retest tests.
            try { await recordRebase({ post: args.post, runId: args.runId, runDir, from: head, to: tip }); }
            catch (err) { return await fail(2, `${into} changed ${overlap.join(", ")} and ${said}, but the rebase could not be recorded: ${message(err)}`); }
            const push = git(at, ...GIT_PUSH, `--force-with-lease=refs/heads/${branch}:${head}`, "origin", `${tip}:refs/heads/${branch}`);
            if (push.status !== 0) return await fail(2, `${into} changed ${overlap.join(", ")} since CI tested it and ${said}, but the rebased branch could not be pushed: ${tail(push.stderr)}`);
            return await fail(3, `${into} changed ${overlap.join(", ")} since CI tested ${short(tested)} and ${said}; pushed ${branch} rebased at ${short(tip)} to test again`);
          }
          log(`${into} changed ${overlap.join(", ")} since CI tested ${short(tested)}; a model judged the diffs independent: ${"why" in verdict ? verdict.why : ""}`);
        }
      }

      // With the landing gate on, the landings behind this one go with it, judged by CI before any step goes out (landSplit.ts).
      let top = tip, batch: StackedMate[] = [], names = "";
      if (pr === null) {
        named = !!gate?.on && !unleased;
        const judged = await judgeLanding({ batching: !unleased, gate, post: args.post, repository: args.repository, exec, at, into, onto, tip, unmarked, runId: args.runId, task: stationRef(), refused, log, ci: args.landingCi, runDir, requeue: () => lease.requeue?.(tokenFile),
          step: (name, run, mine) => stepWatch.run(name, (env, onChild) => runStep(run, at, log, env, (c) => { onChild(c); mine(c); })) });
        if ("code" in judged) return await fail(judged.code, judged.line);
        ({ top, stacked: batch, names } = judged);
        if (latest() !== onto) { log(`${into} moved while CI ran on ${short(top)}; onto it again`); continue; }
        if (!gated && (await gateCameOn({ post: args.post, repository: args.repository, into, log }))) continue;
      }
      // The before-merge steps the change's files call for, run from the rebased tree: the client lands on the
      // default branch the moment the merge does, so a backend it calls goes out first.
      const main = mainSteps(exec, at, onto);
      if (main.refused) return await fail(2, main.refused);
      // A batch's steps are those every change in it calls for, sent once from its top.
      const steps = deploysFor(main.steps.filter((s) => !(gated && !s.target)), batch.length ? lines(git(at, "diff", "--name-only", "--no-renames", onto, top).stdout) : files);
      if (steps.length && unleased) return await fail(2, needsLease(steps));
      // Installed again when a dependency file differs from the tree's last setup (a later round's batch can bump one).
      if (steps.length) {
        const stale = !!setUpFrom && lines(git(at, "diff", "--name-only", setUpFrom, top).stdout).some((f) => DEPENDENCY_FILE.test(f));
        await work.setup(stale);
        if (!setUpFrom || stale) setUpFrom = top;
      }
      const killed = new Set<ShipDeployStep>();
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (!(await leaseHeld())) return await fail(2, lostLease(step.name));
        if (latest() !== onto) { log(`${into} moved before ${step.name}; onto it again`); continue rounds; }
        // Before anything of it reaches production, and renewed before each further step: a dropped change's code never runs there.
        const asked = await mayAllLand(batch);
        if (asked === "rebuild") continue rounds;
        if (asked) return await mayNot(asked.no);
        log(`before the merge, ${step.name}: ${step.run}`);
        const began = Date.now();
        const r = await stepWatch.run(step.name, (env, onChild) => runStep(step.run, at, log, { CAST_SHIP_BASE: onto, CAST_SHIP_TIP: top, ...(gated ? { CAST_LANDING_CI_SHA: top } : {}), ...env }, onChild));
        if (stepWatch.stalled() || stepWatch.cut()) return await fail(2, lostLease(step.name, true));
        if (r.code !== 0) {
          // Killed from outside (a host's memory guard, 2026-12-30), which says nothing about the change: once more, past the same checks.
          const kill = (r.code === 143 || r.code === 137) && !stopping.signal.aborted;
          if (kill) {
            const next = await treeAfterKill(work, () => makeTree(top), args.drainMs);
            if (next === "running") {
              stray = true;
              return refuse(`${step.name} was killed (exit ${r.code}) and what it started still runs, so nothing merged and the turn to deploy is left to lapse${deployed.size ? `; ${[...deployed.keys()].join(", ")} went out before it` : ""}`);
            }
            if ("error" in next) return await fail(2, `${step.name} was killed (exit ${r.code}), and ${next.error}`);
            tree = work = next; at = work.path;
            await work.setup(); setUpFrom = top;
          }
          if (latest() !== onto) { log(`${into} moved while ${step.name} ran (${tail(r.output)}); onto it again`); continue rounds; }
          if (kill && !killed.has(step)) {
            log(`${step.name} was killed (exit ${r.code}), not by this landing; it runs once more`);
            killed.add(step); i--; continue;
          }
          return await fail(2, `before-merge step ${step.name} failed (exit ${r.code})${names ? ` (on a batch of ${batch.length + 1} landings: ${names}; it may be another landing's)` : ""}: ${tail(r.output) || "no output"}`);
        }
        // Every change in line waits while a step runs, so a slow one leaves its own words: a deploy of 11 minutes on
        // 2027-01-02 said nothing about where they went.
        const took = Math.round((Date.now() - began) / 1000);
        log(`${step.name} took ${took}s${took >= SLOW_STEP_S ? `; its last words:\n${r.output.trim().slice(-4000)}` : ""}`);
        deployed.set(step.name, { step, tip: top });
      }
      const now = latest();
      if (steps.length && now && now !== onto && deploysFor(steps, lines(git(at, "diff", "--name-only", "--no-renames", onto, now).stdout)).length) {
        log(`${into} moved to ${short(now)} under what the before-merge steps deployed; onto it again`);
        continue;
      }
      if (pr === null) {
        // No pull request: the rebased commit itself goes onto the default branch, a fast forward. A push refused
        // because the default branch moved is another round onto it.
        if (!(await leaseHeld())) return await fail(2, lostLease("the landing"));
        if (unleased) log(`warning: landing without the repository's turn: ${unleased}`);
        const withdrawn = batchWithdrawn(exec, at, batch);
        if (withdrawn) { log(withdrawn); continue; }
        // The last question before the push, for this run and each one it carries.
        const asked = await mayAllLand(batch);
        if (asked === "rebuild") continue;
        if (asked) return await mayNot(asked.no);
        const push = pushDefaultBranch(exec, at, { tip: top, into, repository: args.repository, tokenCommand: args.pushTokenCommand });
        if (push.status !== 0) {
          // Matched against the whole refusal: git prints the line naming a non-fast-forward before four advice hints,
          // so the tail the failure quotes never holds it. A push racing another comes back "cannot lock ref" (ct-112206).
          const said = tail(push.stderr || push.stdout);
          if (/\[rejected\]|non-fast-forward|fetch first|stale info|cannot lock ref/i.test(`${push.stderr}\n${push.stdout}`)) { log(`${into} moved before the push (${said}); onto it again`); continue; }
          return await fail(2, `git push origin ${short(top)}:${into} failed: ${said}`);
        }
        marks.landed();
        pushedDirect = top;
        landedOnto = onto;
        if ((carried = batch).length) log(`${into} is at ${short(top)} with ${names}`);
      }
      break;
    }

    if (!(await leaseHeld())) return await fail(2, lostLease("the merge"));
    if (unleased && pr !== null) log(`warning: merging without the repository's turn: ${unleased}`);
    const no = pr === null ? null : await marks.ask({ run: args.runId, sha: head, confirm });
    if (no) return await mayNot(no);
    const landed = pr === null ? { sha: pushedDirect } : mergePullRequest(exec, at, { pr: String(pr), branch, head, into, wait: args.wait });
    if ("reason" in landed) return await fail(2, landed.reason);
    marks.landed();
    // In a batch this landing's own commit is its tip, under the mates' on the pushed top: merge.json names it.
    const mine = pr === null ? tip : landed.sha;
    const landedUrl = pr === null ? commitUrl(args.repository, mine) : url;
    writeMergeJson(args, landedUrl, mine);
    // What the landed commit holds under a step's paths can differ from the tree it deployed (main moved after the
    // last check, or GitHub's squash merged differently from the local rebase): those steps go out again from main.
    const outcomes: Outcome[] = [];
    const again: Array<{ step: ShipDeployStep; tip: string }> = [];
    for (const d of deployed.values()) {
      if (deploysFor([d.step], lines(git(at, "diff", "--name-only", "--no-renames", d.tip, landed.sha).stdout)).length) again.push(d);
      else outcomes.push({ step: d.step, ok: true, sha: landed.sha });
    }
    if (again.length) {
      log(`${again.map((d) => d.step.name).join(", ")}: the landed ${short(landed.sha)} differs from what went out at ${short(again[0].tip)}; again from ${into}`);
      noteRestoring(`sending ${again.map((d) => d.step.name).join(", ")} again from ${into} after the merge`);
      const sent = await sendFromMain(again.map((d) => d.step), again[0].tip);
      noteRestoring(null);
      for (const o of sent.outcomes) if (!o.ok) log(`merged, but ${o.step.name} failed again from ${short(o.sha)}: production runs it at ${short(again[0].tip)} (${tail(o.output ?? "")})`);
      outcomes.push(...sent.outcomes);
    }
    return await recordLanded(args, afterLease, landedUrl, mine, outcomes, { from: pr === null ? landedOnto : `${landed.sha}^` },
      batchPass(exec, at, { tip, onto: landedOnto, runId: args.runId, task: stationRef() }, carried, landed.sha));
  } finally {
    await marks.release();
    if (!stray) { back ? keepPlaceIn(tokenFile, await lease.park()) : await lease.release(); }
    // The lease is the next landing's now, which waits for this lock with it: what is left here is tidying up, of a tree
    // with a lock of its own. On 2026-12-31 it took 5 minutes once, with the turn in the next landing's hands.
    unlock();
    if (named) nameTop(exec, args.cwd, args.runId, null, log);
    offSignals();
    if (tree && !stray) await tree.release();
  }
}

/**
 * Until the returned off, SIGINT and SIGTERM end the station: its wait leaves the line, or its running step is stopped
 * and then its held lease released, and then it exits 128 + the signal (0, naming the sha, once merged). A station the runner ended (its timeout, a cancelled run) kept the lease for the
 * ten minutes it takes to lapse, and every merge behind it waited. The listeners stay on until the exit: a signal that
 * another handler raises again (lockFile.ts) must not take the default exit before the release has gone out.
 */
export function stopOnSignal(args: MergeStationArgs, stopping: AbortController, release: () => Promise<unknown>): () => void {
  const signals: EventEmitter = args.signals ?? process;
  const exit = args.exit ?? ((code: number) => process.exit(code));
  return onStepSignal(signals, (code) => {
    if (stopping.signal.aborted) return;
    stopping.abort();
    const ending = stopThenRelease(stopSteps, release, args.log);
    holdExit(ending);
    // A held tree's own handler (mergeScratch) exits once the tree is released; exiting here first would cut that off.
    // Past the merge the change is merged, and says so with exit 0, as that handler does.
    void ending.finally(() => {
      if (signals === process && treeOwnsExit()) return;
      const sha = landedAs();
      if (sha) { console.log(sha); exit(0); } else exit(code);
    });
  });
}

export const commitUrl = (repository: string | null | undefined, sha: string) => (repository ? `https://github.com/${repository}/commit/${sha}` : sha);

/** merge.json, written the moment the merge lands, before anything else can stop the station. */
function writeMergeJson(args: MergeStationArgs, url: string, sha: string): void {
  fs.mkdirSync(args.runDir, { recursive: true });
  fs.writeFileSync(path.join(args.runDir, "merge.json"), `${JSON.stringify({ sha, pr: args.pr, url }, null, 2)}\n`);
  noteLanded(sha);
}

/** Each step's target recorded as deployed at the sha it went out from (deploys.md DP11, as `cast ship checkout`
 *  records its pass), one record per sha, so Deploy sees what production runs. */
async function recordDeploys(args: MergeStationArgs, url: string, steps: Outcome[], log: Log, batch?: ShipPassBatch): Promise<void> {
  const targeted = steps.filter((s) => s.step.target);
  // A batch's pass, naming every landing it carried, is written once at the sha it pushed, deployed there or not.
  const shas = [...new Set([...(batch ? [batch.pushed] : []), ...targeted.map((s) => s.sha)])];
  for (const sha of args.repository ? shas : []) {
    const commits = batch && sha === batch.pushed ? batch.commits : [];
    try {
      await args.post("/cli/deploys/ship-pass", {
        repository: args.repository, ok: true, stage: "done", pushed: sha, pr_url: url, commits, held: [], started_at: Date.now(),
        deploys: targeted.filter((s) => s.sha === sha).map((s) => ({ name: s.step.name, stage: s.step.stage, ok: s.ok, target: s.step.target, ...(s.output ? { output: s.output.slice(-3000) } : {}) })),
      });
    } catch (err) {
      log(`the before-merge deploys could not be recorded: ${message(err)}`);
    }
  }
}

/** Record the merge as `cast line merge` does, and the deploys that went with it. A landing with no pull request is
 *  cleared by its graph, which the server cannot see (clearDirect), so it records where the change landed as observed:
 *  as a merge it would be refused for want of a role, a stamp or a person's Ship. `landed.from..sha` is what this
 *  landing put on the default branch; the roles guarding its paths hear about it once the lease is released
 *  (afterLease), read from the checkout the change came from, since the station's own tree is gone by then. */
async function recordLanded(args: MergeStationArgs, afterLease: Array<() => Promise<void>>, url: string, sha: string, steps: Outcome[], landed: { from: string }, batch?: ShipPassBatch): Promise<MergeStationResult> {
  const log = args.log ?? (() => {});
  try {
    await args.post("/cli/line/merge/record", { run_id: args.runId, sha, branch: args.branch, into: args.into, pr_url: url, ...(args.pr === null ? { observed: true } : {}) });
  } catch (err) {
    log(`merged, but the merge could not be recorded on the run: ${message(err)}`);
  }
  await recordDeploys(args, url, steps, log, batch);
  afterLease.push(async () => (await import("../land/guardNotify.js")).notifyLanded({ from: landed.from, at: mainCheckout(args.cwd), sha, change: readFrozenChange(args.runDir), exec: args.exec ?? defaultExec,
    post: args.post, log, repository: args.repository ?? null, runId: args.runId, into: args.into }));
  afterLease.push(async () => (await import("./replacedChanges.js")).tellReplaced({ top: mainCheckout(args.cwd), sha, landed: readFrozenChange(args.runDir), post: args.post, exec: args.exec ?? defaultExec, log }));
  // The checkout the change came from moves onto what landed now, its copies of the change replaced by it.
  const { levelAfterLand } = await import("../land/levelSweep.js");
  const levelled = await levelAfterLand(mainCheckout(args.cwd), readFrozenChange(args.runDir), sha).catch((err) => `the checkout was not levelled: ${message(err)}`);
  if (levelled) log(levelled);
  return { code: 0, line: sha };
}

/** `cast ship land`: a direct repository's ship command (line.toml `[line.commands] ship`), run by the change flow's
 *  Land in the run's worktree: it lands that worktree's HEAD, which the run checked and its reviewer passed. */
export async function landCommand(opts: { head?: string; dir?: string; run?: string; pushTokenCommand?: string; cwd: string; post: MergeStationArgs["post"] }): Promise<number> {
  const say = (r: MergeStationResult) => { console.log(r.line); return r.code; };
  const runId = opts.run || process.env.run_id || "";
  const runDir = opts.dir || process.env.run_dir || "";
  if (!runId || !runDir) return say({ code: 2, line: "no run: cast ship land is a direct repository's ship command, run by a flow's Land (it reads $run_id and $run_dir), or pass --run and --dir" });
  const at = defaultExec("git", ["rev-parse", opts.head || "HEAD"], opts.cwd);
  if (at.status !== 0) return say({ code: 2, line: `${opts.head || "HEAD"} does not name a commit in ${opts.cwd}` });
  const origin = defaultExec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], opts.cwd);
  const into = process.env.default_branch || (origin.status === 0 ? origin.stdout.trim().replace(/^origin\//, "") : "main");
  const branch = process.env.branch || defaultExec("git", ["symbolic-ref", "-q", "--short", "HEAD"], opts.cwd).stdout.trim() || "HEAD";
  let repository: string | null = null;
  try { repository = (await import("../prCommand.js")).readLocalGitContext(opts.cwd).repository; } catch {}
  const r = await runMergeStation({ cwd: opts.cwd, pr: null, head: at.stdout.trim(), pushTokenCommand: opts.pushTokenCommand ?? null, branch, runDir, runId, into, repository, stamped: !!process.env.change_id, post: opts.post, log: (l) => console.error(`${new Date().toISOString().slice(11, 19)} ${l}`) });
  return say(landExit(r));
}

/** A ship command's exits the change flow reads (line/ship.sh): 0 landed, 3 rebase and check again, 4 still in line,
 *  anything else not landed. A conflict with the main that moved under Land goes back round: the rebase meets it and
 *  routes it to the session. A wait in line for the lease goes straight back to Land, which asks again with the place
 *  it kept in $run_dir: the server holds a place for a minute, and a rebase and check in between outlast that, so the
 *  run used to rejoin at the back of the line (and spend a rebase visit) after every wait. Land rebases onto the
 *  newest default branch itself once it holds the lease. */
export const landExit = (r: MergeStationResult): MergeStationResult => (r.code === 1 ? { code: 3, line: r.line } : r);

/** `cast flow merge`: the station run from a flow's script, its run named by the run's environment. */
export async function mergeCommand(opts: { pr: string; branch: string; dir: string; run?: string; cwd: string; post: MergeStationArgs["post"] }): Promise<number> {
  const say = (r: MergeStationResult) => { console.log(r.line); return r.code; };
  const runId = opts.run || process.env.run_id || "";
  const pr = Number(opts.pr);
  if (!runId) return say({ code: 2, line: "no run: cast flow merge is a station of a flow run (it reads $run_id), or pass --run" });
  if (!Number.isInteger(pr) || pr <= 0) return say({ code: 2, line: `--pr ${opts.pr} is not a pull request number` });
  const head = defaultExec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], opts.cwd);
  const into = process.env.default_branch || (head.status === 0 ? head.stdout.trim().replace(/^origin\//, "") : "main");
  let repository: string | null = null;
  try { repository = (await import("../prCommand.js")).readLocalGitContext(opts.cwd).repository; } catch {}
  return say(await runMergeStation({ cwd: opts.cwd, pr, branch: opts.branch, runDir: opts.dir, runId, into, repository, post: opts.post, log: (l) => console.log(l) }));
}
