// The Deploy stage of a change flow (docs/architecture/flows.md FL4): it starts
// from the commit Merge put on the default branch, sends the release targets
// the change touches, waits on the ones that deploy themselves (push, auto),
// and says when the commit is live on each (dp-N), that a deploy failed, or that
// a target missed its deadline. It reads the targets the merged commit declares
// (its .codecast files, read from git: deploys.md DP10) and what runs on each as
// `cast line deploy targets --json` prints it, and decides which deploy carries the commit with git ancestry, so
// it needs nothing from the server beyond what every target already records.
// The station that runs it parks: while it waits the run holds no slot and no
// session.
import { ownLines, publisherWords, resultLine } from "./deployWords.js";
import { liveOnGitHub, statusArgs, statusIn } from "./deployStatus.js";
import { spawn } from "../proc.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEPLOY_PAUSE_CAP_MS, DEPLOY_WAIT_CAP_MS, deployDeadlineMs, fileShipsTo, NOT_YOUR_MACHINE, releaseOrder, type DeployTarget, type TargetPaths } from "@codecast/shared/contracts/deployTargets";
import type { MainRedPayload } from "@codecast/shared/contracts/mainRed";
import { deployNoteHeadline } from "@codecast/shared/contracts/lineDeploy";
import { fetchRemote, waitAtMost } from "../gitFetch.js";
import { gitTry } from "../wipSnapshot.js";
import { ciGateOf, decidingGate, type CiGate } from "./ciGate.js";
export { ciGateOf, type CiGate };
import { CALL_MS, changeLanded, firstRed, holds, landedChange, landedCommit, mainCiAt, mergedCommit, redSinceWords, within, type MainCi } from "./awaitDeployGit.js";
export { changeLanded, holds, landedChange, landedCommit, mainCiAt, mergedCommit, redSinceWords, type MainCi };
import { castVersionNeeded, landsConfig, republishLanded, withMergedTree, type Published } from "./republishLanded.js";

/** One deploy of a target, as the targets read lists its history. */
export type TargetDeploy = { short_id: string; status: string; sha?: string | null; created_at?: number; live_at?: number | null; finished_at?: number | null; note?: string | null; /** GitHub had no runner for it, so it tried nothing. */ no_runner?: boolean };
export type DeployTargetRow = {
  name: string;
  paths?: string[];
  runs?: string;
  live?: TargetDeploy | null;
  open?: TargetDeploy | null;
  history?: TargetDeploy[];
  /** The machine that publishes it, where its sends run, and who that is (absent from an older server). */
  device_id?: string | null;
  publisher?: { name: string | null; machine: string | null } | null;
  /** What the target exempts (tests), as its last publish said; absent from an older server. */
  unless?: string[];
  /** Why an automatic deploy pass last skipped this target (deployBehind.ts noteAutoHeld). */
  auto_held?: { why: string; at: number } | null;
  /** Active repository-level production pause from `productions[].pause` in `cast line deploy targets --json`. */
  paused?: { reason?: string; at?: number } | null;
  /** Repository the target belongs to, when reported by `cast line deploy targets --json`. */
  repository?: string | null;
};

export type TargetState =
  | { target: string; state: "live"; deploy: TargetDeploy }
  | { target: string; state: "failed"; deploy: TargetDeploy }
  | { target: string; state: "deploying"; deploy: TargetDeploy }
  | { target: string; state: "waiting"; /** The deploy no runner took, which the server sends again. */ unrun?: string };

/**
 * Whether a target ships any of these files: one under its paths (every path when it names none) that its `unless`
 * does not exempt, read as the server reads it (fileShipsTo). A change of only tests under its paths sends no deploy.
 */
export function targetTouches(t: TargetPaths, files: ReadonlyArray<string>): boolean {
  if (!t.paths?.length && !t.unless?.length) return true;
  return files.some((f) => fileShipsTo(t, f));
}

/**
 * Where the commit stands on one target: live once a live deploy's sha holds it, failed when the newest deploy that
 * would have carried it failed and none since carries it, going out while an open deploy holds it, else waiting for a
 * deploy. `carries(sha)` says whether a deployed sha holds the commit (git ancestry).
 */
export async function targetState(t: DeployTargetRow, carries: (sha: string) => Promise<boolean>): Promise<TargetState> {
  const rows = [...(t.history ?? []), ...(t.live ? [t.live] : []), ...(t.open ? [t.open] : [])]
    .filter((d, i, all) => d.sha && all.findIndex((x) => x.short_id === d.short_id) === i)
    .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
  const holding: TargetDeploy[] = [];
  for (const d of rows) if (await carries(d.sha!)) holding.push(d);
  // The first live deploy that carried it is the one that took it live.
  const live = holding.filter((d) => d.status === "live").sort((a, b) => (a.live_at ?? a.created_at ?? 0) - (b.live_at ?? b.created_at ?? 0))[0];
  if (live) return { target: t.name, state: "live", deploy: live };
  const newest = holding[0];
  if (newest?.status === "failed") return { target: t.name, state: "failed", deploy: newest };
  if (newest && (newest.status === "requested" || newest.status === "running")) return { target: t.name, state: "deploying", deploy: newest };
  return { target: t.name, state: "waiting" };
}

/**
 * A target the run owns: Live means every touched target carries the change. `send`: a release target that runs here,
 * which the stage sends and then waits on. `wait`: a push target (it deploys itself when main moves), an auto one (the
 * server sends it once CI on main is green), a release target in a flow that sends nothing (`send=""`), one a person
 * sends (`others`: a press target, the line profile's own), or one Merge sent before the merge (`merge`: a
 * target whose `ship` step runs before_push), which the run only ever waits on.
 */
export type Duty = {
  target: string;
  action: "send" | "wait";
  how: "release" | "push" | "auto" | "others" | "merge";
  /** Who sends an `others` target: "a person". */
  by?: string;
  deadlineMs: number;
  /** Its send waits for main CI's verdict: the CI its `ci_workflow` names, else its `ci` step's workflow or every check. */
  ci: CiGate | null;
  /** Touched targets that must be live with the commit before the run sends it. */
  after: string[];
  /** A push target's own deploy status on GitHub (`live = "github-status:<context>"`), asked while the server's record waits. */
  status?: string;
};

export type DeployDuties = { duties: Duty[]; /** Touched targets held back on purpose (`except`), which the run does not wait on. */ left: string[] };

/**
 * The target a line profile's `[line.deploy]` sends, with who sends it: a person pressing Deploy.
 * The run never sends it, whatever its policy says; it waits for it.
 */
export function lineHeld(deploy: { command?: string | null; target?: string | null; trigger?: string | null } | null | undefined): Record<string, string> {
  if (!deploy?.command && !deploy?.target) return {};
  return { [(deploy.target ?? "deploy").toLowerCase()]: "a person" };
}

/**
 * How long Deploy waits for a target Merge sent to show a deploy carrying the merged commit. Merge records its
 * before-merge deploys as it lands, so a longer wait only means the send failed or was not recorded.
 */
export const MERGE_SENT_GRACE_MS = 10 * 60_000;

/**
 * What the stage does with each target the change's files touch: sends `release` targets that run here (only waits on
 * them with `send: false`), waits on `push` and `auto` ones, and waits on, never sends, `press` targets, the line
 * profile's own target (`held`: target to who sends it) and a target Merge sends before the merge (its `ship` step
 * runs before_push): sending that one from here would deploy the checkout's working tree, other sessions' edits
 * included, rather than the merged commit. A target held back on purpose (`except`) is not waited on, but still holds
 * the targets that go after it.
 */
export function deployDuties(declared: DeployTarget[], files: ReadonlyArray<string>, opts: { except?: ReadonlyArray<string>; held?: Readonly<Record<string, string>>; send?: boolean } = {}): DeployDuties {
  const duties: Duty[] = [];
  const left: string[] = [];
  const send = opts.send ?? true;
  // A deploy workflow's own run says nothing about the code, so no gate that reads every workflow waits on one.
  const exclude = declared.flatMap((t) => (t.workflow ? [t.workflow] : []));
  const gate = (g: CiGate): CiGate => (g.workflow || !exclude.length ? g : { ...g, exclude });
  const touched = new Set<string>();
  for (const t of releaseOrder(declared)) {
    if (!targetTouches(t, files)) continue;
    touched.add(t.name);
    const held = opts.held?.[t.name];
    if (opts.except?.includes(t.name)) left.push(`${t.name} is held back`);
    else if (t.runs === "here" && t.ship_stage === "before_push") duties.push({ target: t.name, action: "wait", how: "merge", by: "Merge", deadlineMs: t.deadline ?? MERGE_SENT_GRACE_MS, ci: null, after: [] });
    else if (held || (t.runs === "here" && t.policy === "press")) duties.push({ target: t.name, action: "wait", how: "others", by: held ?? "a person", deadlineMs: deployDeadlineMs(t, true), ci: null, after: [] });
    else if (t.runs === "push") duties.push({ target: t.name, action: "wait", how: "push", deadlineMs: deployDeadlineMs(t), ci: null, after: [], ...(t.live?.kind === "github-status" ? { status: t.live.context } : {}) });
    else if (t.policy === "auto") duties.push({ target: t.name, action: "wait", how: "auto", deadlineMs: deployDeadlineMs(t), ci: decidingGate(t.ci_workflow) ?? gate({}), after: [] });
    else duties.push({ target: t.name, action: send ? "send" : "wait", how: "release", deadlineMs: deployDeadlineMs(t), ci: t.ci ? decidingGate(t.ci_workflow) ?? gate(ciGateOf(t.ci)) : null, after: t.after ?? [] });
  }
  // An `after` the change does not touch is not waited on, as a release has it.
  return { duties: duties.map((d) => ({ ...d, after: d.after.filter((a) => touched.has(a)) })), left };
}

/**
 * A Send that stopped on a refusal before anything went out: a release already in flight, a wait for one that ran out,
 * another person's machine, or credentials the sending machine lacks (no upload starts without them). Any other Send
 * failure may have sent part of it (an OTA published to one channel of several, a release dispatched before its run
 * was read), so it is not called unsent.
 */
const PRE_SEND = new RegExp(`(?:already in flight|still waiting for|${NOT_YOUR_MACHINE}|is sent only from|account is required|not logged in|\\bEXPO_TOKEN\\b|\\bGH_TOKEN\\b|credentials|unauthori[sz]ed|authentication (?:required|failed))`, "i");

/** Whether a failed deploy sent nothing: it stopped at CI, or at Send on a refusal that comes before any upload (PRE_SEND). */
export function sentNothing(d: Pick<TargetDeploy, "note">): boolean {
  const headline = deployNoteHeadline(d.note) ?? "";
  return /^Stopped at CI\b/.test(headline) || (/^Stopped at Send\b/.test(headline) && PRE_SEND.test(headline));
}

/**
 * The stop for deploys that failed: one that sent nothing (sentNothing) never carried the commit and is not called its
 * deploy ("No deploy took … out"); any other did or may have gone out. Each names its headline cause, after the
 * `<target> dp-N` the stop's readers find it by.
 */
export function failedWords(short: string, failed: Array<{ target: string; deploy: TargetDeploy }>): string {
  const unsent = sentNothing;
  const said = failed.map(({ target, deploy }) => {
    const headline = deployNoteHeadline(deploy.note);
    if (!unsent(deploy)) return `${target} ${deploy.short_id}${headline ? ` (${headline})` : ""}`;
    const step = headline!.match(/^Stopped at (CI|Send)/)![1];
    const cause = headline?.replace(/^Stopped at [^:]+:\s*/, "").replace(/^Stopped at [^.]+\.$/, "");
    return `${target} ${deploy.short_id} stopped at ${step} before sending anything${cause ? ` (${cause})` : ""}`;
  });
  const lead = failed.every(({ deploy }) => unsent(deploy)) ? `No deploy took ${short} out` : `The deploy that carried ${short} failed`;
  return `${lead}: ${said.join(", ")}. A later deploy that takes it live ends this run at Live.`;
}

/**
 * A deploy going out, in words: what its send is waiting on when it said so ("Waiting for the CLI release in flight
 * (runs 46042822000)", lineDeploy.ts runDeployStep), else that it is sending.
 */
export function deployingWords(d: TargetDeploy, short: string): string {
  const waiting = (d.note ?? "").split("\n")[0].trim().match(/^waiting for\b\s*(.*)$/i)?.[1];
  return waiting ? `${d.short_id} waits for ${waiting.replace(/\s+\)/g, ")")}, then sends ${short}` : `${d.short_id} sending ${short}`;
}

/** Since when nobody has sent a target: its live deploy's commit, when one is recorded. */
function unsentSince(row: DeployTargetRow | undefined, target: string): string | undefined {
  return row?.live?.sha ? `nobody has sent ${target} since ${row.live.sha.slice(0, 7)} in ${row.live.short_id}` : undefined;
}

/**
 * When the wait for one merged commit began and when each target's own deadline started, kept beside the run's files
 * so a station re-run mid-wait keeps them. `stuck` marks a wait that ended at Deploy stuck: a resume of that run is a
 * person asking for another try, which starts a fresh clock.
 */
export type DeployClock = {
  sha: string;
  start: number;
  since: Record<string, number>;
  /** Active (unpaused) milliseconds banked per target before a pause. */
  elapsed?: Record<string, number>;
  /** Targets paused on the last readable poll, mapped to when the pause began/was seen. */
  paused?: Record<string, number>;
  /** Active (unpaused) milliseconds banked toward the 25h overall cap before a pause. */
  capElapsed?: number;
  /** When the current active stretch toward the 25h overall cap began (defaults to `start`). */
  capSince?: number;
  /** Wall-clock timestamp when the whole wait entered a paused state (all pending watched targets paused). */
  capPausedAt?: number;
  stuck?: boolean;
};

/** Whether a production pause holds this target's send (push targets self-deploy and merge targets already ran). */
function pauseHeld(d: Duty, row: DeployTargetRow | undefined): { reason?: string; at?: number } | null {
  if (d.how === "push" || d.how === "merge") return null;
  // Authoritative `productions[].pause === null` overrides stale `auto_held` (which rewrites every ~10m).
  if (row?.paused === null) return null;
  if (row?.paused) return { reason: row.paused.reason, at: row.paused.at };
  if (row?.auto_held?.why && /\bpaused\b/i.test(row.auto_held.why)) return { reason: row.auto_held.why, at: row.auto_held.at };
  return null;
}

/** Active (unpaused) milliseconds accumulated for one target so far, or undefined before it ever became ready. */
function activeElapsedMs(clock: DeployClock, target: string, now: number): number | undefined {
  const banked = clock.elapsed?.[target];
  const since = clock.since[target];
  if (since !== undefined) return (banked ?? 0) + Math.max(0, now - since);
  return banked;
}

/** Active (unpaused) milliseconds accumulated toward the 25h overall wait cap. */
function capActiveMs(clock: DeployClock, now: number): number {
  const banked = clock.capElapsed ?? 0;
  if (clock.capPausedAt !== undefined) return banked;
  return banked + Math.max(0, now - (clock.capSince ?? clock.start));
}

export type DeployWaitIO = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Main's head on origin, fetched fresh, so a deploy of a newer head is in this checkout's history. */
  mainHead: () => Promise<string | null>;
  /** The targets as the server records them (what is live and going out on each); null when the read failed. */
  targets: () => Promise<DeployTargetRow[] | null>;
  /** Whether a deployed sha holds the merged commit. */
  carries: (deployed: string) => Promise<boolean>;
  /** CI on a commit of main, as one target's gate reads it. */
  mainCi: (sha: string, gate: CiGate) => Promise<MainCi>;
  /** Where main went red at or before this commit, in words ("5e4d3c2", or the culprit and its subject), when known. */
  redSince: (sha: string, gate: CiGate) => Promise<string | null>;
  /** Whether GitHub holds a success of this deploy status on `sha`. */
  statusPassed?: (sha: string, context: string) => Promise<boolean>;
  /** Send these targets (`cast deploy`); resolves when that release ends, with its exit code and last lines. */
  send: (targets: string[]) => Promise<{ code: number; last: string }>;
  /** This machine's device id: a target another machine publishes is sent from there, never from here. */
  here?: string;
  /** Where the change stands, each time that changes. */
  progress: (line: string) => void;
  /** One blocker on the run's task. */
  block: (text: string) => Promise<void>;
  clock: { load: () => DeployClock | null; save: (c: DeployClock) => void };
  /** Between polls while no deploy the run sent is out: may move the wait onto a newer installed CLI (stationReexec.ts). */
  between?: (wait: DeployWaitPlace) => Promise<void>;
};

/** Where a wait stands between polls: its clock, and the deploys it holds as failed at a head main had not passed. */
export type DeployWaitPlace = { clock: DeployClock; held: string[] };
/** All a Deploy station hands a newer CLI: the wait's place, and the merged commit and duties it read at the start. */
type DeployPlace = DeployWaitPlace & { merged: { sha: string; files: string[] }; plan: DeployDuties };

export type DeployWaitResult = { code: 0 | 1 | 3 | 5 | 6; line: string };

const days = (ms: number) => {
  const d = Math.max(1, Math.floor(ms / 86_400_000));
  return `${d} ${d === 1 ? "day" : "days"}`;
};

const minutes = (ms: number) => {
  const m = Math.max(0, Math.floor(ms / 60_000));
  return m >= 120 ? `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ""}` : `${m}m`;
};

/**
 * Send the run's release targets, each once main CI and its `after` targets allow it, and wait until the merged
 * commit is live on every target it owns. A target's active deadline runs from when it could first go out, and the
 * whole wait's active time is capped at DEPLOY_WAIT_CAP_MS; both clocks stand still while production is paused.
 * Ends 0 live, 1 when a deploy that would carry it failed, 5 when a target missed its deadline or the active cap
 * (after one blocker on the task), 6 when the wait has lasted DEPLOY_PAUSE_CAP_MS (7 days) while production is still
 * paused (after one blocker on the task, ending at Still paused), and with `once` (which sends nothing) 3 while it
 * still waits.
 */
export async function awaitDeploy(input: { sha: string; base: string; plan: DeployDuties; intervalMs: number; once?: boolean; held?: string[] }, io: DeployWaitIO): Promise<DeployWaitResult> {
  const { sha, plan } = input;
  const short = sha.slice(0, 7);
  const duties = plan.duties;
  // Targets the run only waits on that the server's last read had no record of, and that hold no other target: no
  // reader would say one is live, so it does not hold Live while another target can say the commit is live. Read
  // again on every look, so a target published mid-wait is waited on again. When no target can say so (an empty
  // answer, every target unrecorded), the run keeps waiting and its deadlines end it stuck, never a silent pass.
  let unknown: string[] = [];
  const watched = () => {
    const known = duties.filter((d) => !unknown.includes(d.target));
    return known.length ? known : duties;
  };
  const tailOf = () => {
    const skipped = unknown.filter((t) => !watched().some((d) => d.target === t));
    const notes = [...plan.left, ...skipped.map((t) => `${t} has no record on the server, so nothing says when it is live; not waited on`)];
    return notes.length ? ` ${notes.join("; ")}.` : "";
  };
  if (!plan.duties.length) return { code: 0, line: `${short} is on main; nothing this run deploys ships its files.${tailOf()}` };
  const kept = io.clock.load();
  const clock: DeployClock = kept && kept.sha === sha && !kept.stuck ? structuredClone(kept) : { sha, start: io.now(), since: {} };
  io.clock.save(clock);
  // Each release target asked for: null while its `cast deploy` runs, then how that ended.
  const sent = new Map<string, { code: number; last: string } | null>();
  // Deploys that failed at a head main had not yet passed: a hold, not a failure, for as long as the wait runs.
  // A wait resumed on a newer CLI keeps them: one counted failed there would end the run as a failed deploy.
  const heldDeploys = new Set<string>(input.held ?? []);
  // Where each target last stood, so a deadline missed while the server cannot be read still names a state.
  const live = new Map<string, string>();
  const said = new Map<string, { words: string; detail?: string }>(plan.duties.map((d) => [d.target, { words: "nothing recorded yet" }]));
  const words = (t: string, clockText?: string) => {
    const s = said.get(t)!;
    const paren = [s.detail, clockText].filter(Boolean).join("; ");
    return `${s.words}${paren ? ` (${paren})` : ""}`;
  };
  let line = "";
  let unread: number | null = null;
  for (;;) {
    // Taken before the targets are read: a release that had ended by now has its deploys in that read.
    const ended = new Map(sent);
    const head = await io.mainHead();
    const rows = await io.targets();
    const now = io.now();
    if (rows) {
      const holding = new Set(duties.flatMap((d) => d.after));
      unknown = duties.filter((d) => d.action === "wait" && !holding.has(d.target) && !rows.some((r) => r.name === d.target)).map((d) => d.target);
      const ci = new Map<string, MainCi>();
      const ciAt = async (at: string, gate: CiGate) => {
        const key = `${at} ${gate.runner ? `runner:${gate.runner}` : gate.workflow ?? `* -${(gate.exclude ?? []).join(",")}`}`;
        return ci.get(key) ?? ci.set(key, await io.mainCi(at, gate)).get(key)!;
      };
      // An `after` target the run does not send (a person, a role, a push or the server sends it, or it is held back)
      // holds its dependents until a deploy carrying the commit is live on it, as the target's own record says (a ship
      // pass that sent it before the merge counts). One the run sends goes in the same `cast deploy`, which orders them.
      const owned = new Set(duties.map((d) => d.target));
      const sends = new Set(duties.filter((d) => d.action === "send").map((d) => d.target));
      const outsideLive = new Map<string, boolean>();
      for (const a of new Set(duties.flatMap((d) => d.after).filter((a) => !owned.has(a)))) {
        const row = rows.find((r) => r.name === a);
        outsideLive.set(a, row ? (await targetState(row, io.carries)).state === "live" : false);
      }
      const states = new Map<string, TargetState>();
      for (const d of duties) {
        const row = rows.find((r) => r.name === d.target);
        let s: TargetState = row ? await targetState(row, io.carries) : { target: d.target, state: "waiting" };
        // A gated send that went out at a head that turned out red or still running failed at its own CI step: main
        // moved between the gate and the send (a deploy sends main's head, DP13). Red main holds a release, it does
        // not fail it, so the target goes back to waiting for green and is sent again.
        if (s.state === "failed" && d.action === "send" && d.ci && s.deploy.sha && (heldDeploys.has(s.deploy.short_id) || (await ciAt(s.deploy.sha, d.ci)).state !== "passed")) {
          heldDeploys.add(s.deploy.short_id);
          s = { target: d.target, state: "waiting" };
          if (ended.get(d.target)) { sent.delete(d.target); ended.delete(d.target); }
        }
        // A deploy GitHub had no runner for tried nothing: the server passes over it (lastTriedDeploy) and sends an auto
        // target's commit again, unless an older deploy ran and failed on it.
        const unrun = s.state === "failed" && s.deploy.no_runner && d.how === "auto" ? s.deploy.short_id : null;
        if (unrun) s = Object.assign(await targetState({ ...row!, history: row!.history?.filter((h) => !h.no_runner) }, io.carries), { unrun });
        states.set(d.target, s);
      }
      const failed = [...states.values()].filter((s): s is Extract<TargetState, { state: "failed" }> => s.state === "failed");
      // The stop is not final: a later deploy that takes the commit live ends the run at Live (convex deployCarries.completeLiveRuns).
      if (failed.length) return { code: 1, line: failedWords(short, failed.map((s) => ({ target: s.target, deploy: s.deploy }))) };
      // Once a target's release has ended with no deploy carrying the commit, it will get none.
      const unsent = duties.filter((d) => ended.get(d.target) && states.get(d.target)!.state === "waiting");
      if (unsent.length) {
        // A deploy asked for since the wait began that went out without the commit sent the head of a checkout that
        // had not pulled it.
        const away: string[] = [];
        const why = unsent.map((d) => {
          const row = rows.find((r) => r.name === d.target);
          const newest = [...(row?.history ?? []), ...(row?.live ? [row.live] : []), ...(row?.open ? [row.open] : [])]
            .filter((x) => x.sha && (x.created_at ?? 0) >= clock.start).sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0];
          if (newest) return `${d.target} ${newest.short_id} sent ${newest.sha!.slice(0, 7)}, so the checkout that publishes it may be behind origin/${input.base}`;
          // The server refused to ask the machine that publishes it, another person's, to send it: which machine
          // sends it is what a person needs, not the release's FAIL lines. Any other cause is said as it is.
          const said = ownLines(ended.get(d.target)!.last, d.target);
          if (said.includes(NOT_YOUR_MACHINE) && row?.device_id && io.here && row.device_id !== io.here) {
            away.push(d.target);
            return `${d.target} is sent only from ${publisherWords(row.publisher)}, not from this machine`;
          }
          return `cast deploy sent no deploy of ${d.target} (${said})`;
        });
        const next = away.length ? ` ${short} is on main and goes out with ${away.join(" and ")}'s next deploy.` : "";
        if (away.length === why.length) return { code: 1, line: `This run could not send ${away.join(" or ")}: ${why.join("; ")}.${next}` };
        return { code: 1, line: `No deploy carries ${short}: ${why.join("; ")}.${next}` };
      }
      for (const s of states.values()) if (s.state === "live") live.set(s.target, s.deploy.short_id);
      for (const d of duties) {
        const at = d.status && !live.has(d.target) && states.get(d.target)!.state === "waiting" ? await liveOnGitHub(d.status, [head ?? sha, sha], io) : null;
        if (at) live.set(d.target, `${at.slice(0, 7)} (GitHub's status)`);
      }
      if (watched().every((d) => live.has(d.target))) return { code: 0, line: `Live: ${short} on ${watched().map((d) => `${d.target} ${live.get(d.target)}`).join(", ")}.${tailOf()}` };
      const ciWords = async (at: string, g: CiGate, verdict: MainCi) => {
        if (verdict.state !== "failed") return verdict.state === "running" ? "running" : "no CI yet";
        const since = await io.redSince(at, g);
        return `red${since ? ` since ${since}` : ""}: ${verdict.red.join(", ") || "a check"}`;
      };
      const batch: string[] = [];
      let clockDirty = false;
      for (const d of duties) {
        const s = states.get(d.target)!;
        if (s.state === "live") continue;
        const row = rows.find((r) => r.name === d.target);
        const paused = s.state === "deploying" ? null : pauseHeld(d, row);
        const unasked = d.action === "send" && !sent.has(d.target) && s.state === "waiting";
        // A deploy sends main's head (DP13), so the CI that gates it is CI on that head, not on the merged commit.
        const ciSha = s.state === "deploying" ? s.deploy.sha ?? head : head;
        const verdict = d.ci && ciSha && (s.state === "deploying" || d.how === "auto" || s.state === "waiting") ? await ciAt(ciSha, d.ci) : null;
        // Sent in the same `cast deploy` as an `after` target the run sends, it goes out once that one is live: the
        // release orders them. One the run does not send holds it unsent until it is live with the commit.
        const notLive = d.after.filter((a) => sends.has(a) && !live.has(a));
        const heldBy = d.after.filter((a) => !sends.has(a) && !live.has(a) && !outsideLive.get(a));
        const green = !d.ci || verdict?.state === "passed";
        if (unasked && !paused && !heldBy.length && notLive.every((a) => batch.includes(a)) && green && !input.once) batch.push(d.target);
        // Its deadline runs only while it can go out (every `after` target live, gated main green, and not paused):
        // time spent paused banks any active time already used and freezes the target's clock until the pause lifts.
        const ready = s.state === "deploying" || (!paused && !notLive.length && !heldBy.length && green);
        if (paused) {
          clock.paused ??= {};
          if (clock.since[d.target] !== undefined) {
            clock.elapsed ??= {};
            clock.elapsed[d.target] = (clock.elapsed[d.target] ?? 0) + Math.max(0, now - clock.since[d.target]);
            delete clock.since[d.target];
            clock.paused[d.target] = paused.at ?? now;
            clockDirty = true;
          } else if (clock.paused[d.target] === undefined) {
            clock.paused[d.target] = paused.at ?? now;
            clockDirty = true;
          }
        } else {
          if (clock.paused?.[d.target] !== undefined) {
            delete clock.paused[d.target];
            if (!Object.keys(clock.paused).length) delete clock.paused;
            clockDirty = true;
          }
          if (ready && clock.since[d.target] === undefined) {
            clock.since[d.target] = now;
            clockDirty = true;
          }
        }
        if (unknown.includes(d.target)) said.set(d.target, { words: "no record on the server, so nothing says when it is live" });
        else if (heldBy.length && s.state !== "deploying") said.set(d.target, { words: `held until ${heldBy.join(", ")} ${heldBy.length > 1 ? "are" : "is"} live with ${short}` });
        else if (paused) said.set(d.target, { words: "production is paused", detail: paused.reason && !/^production is paused$/i.test(paused.reason) ? paused.reason : undefined });
        else if (verdict && verdict.state !== "passed") said.set(d.target, { words: `waiting on main CI at ${ciSha!.slice(0, 7)}`, detail: await ciWords(ciSha!, d.ci!, verdict) });
        else if (s.state === "deploying") said.set(d.target, { words: deployingWords(s.deploy, short) });
        else if (notLive.length) said.set(d.target, { words: `waiting for ${notLive.join(", ")} to go live first` });
        else if (d.how === "others") said.set(d.target, { words: `waiting for ${d.by} to send it`, detail: unsentSince(row, d.target) });
        else if (d.how === "merge") said.set(d.target, { words: `Merge sent it before the merge, but no recorded deploy carries ${short} yet: its send failed or was not recorded (the run's merge.log says which)` });
        else if (d.how === "release") said.set(d.target, d.action === "send" ? { words: `asking for a deploy of ${short}` } : { words: `waiting for the next \`cast deploy ${d.target}\` or a change run that sends it`, detail: unsentSince(row, d.target) });
        else if (d.how === "push") said.set(d.target, { words: `waiting for its push deploy to carry ${short}` });
        else said.set(d.target, { words: s.state === "waiting" && s.unrun ? `GitHub had no runner free for ${s.unrun}; waiting for the server to send ${short} again` : `waiting for the server to send ${short} once main CI is green` });
      }
      // Pause the 25h overall active cap while every pending watched target is paused (directly or behind a paused `after` target).
      const pendingWatched = watched().filter((d) => !live.has(d.target));
      const allPaused = pendingWatched.length > 0 && pendingWatched.every((d) => clock.paused?.[d.target] !== undefined || d.after.some((a) => clock.paused?.[a] !== undefined));
      if (allPaused) {
        if (clock.capPausedAt === undefined) {
          clock.capElapsed = (clock.capElapsed ?? 0) + Math.max(0, now - (clock.capSince ?? clock.start));
          delete clock.capSince;
          clock.capPausedAt = now;
          clockDirty = true;
        }
      } else if (clock.capPausedAt !== undefined) {
        delete clock.capPausedAt;
        clock.capSince = now;
        clockDirty = true;
      }
      if (clockDirty) io.clock.save(clock);
      if (batch.length) {
        io.progress(`Sending ${batch.join(", ")} for ${short}.`);
        for (const t of batch) sent.set(t, null);
        const done = (r: { code: number; last: string }) => { for (const t of batch) sent.set(t, r); };
        io.send(batch).then(done, (err) => done({ code: 1, last: err instanceof Error ? err.message : String(err) }));
      }
    }
    // Reads failing since: a stop names the last state it saw and how long it has seen nothing since (ct-114604).
    unread = rows ? null : unread ?? now;
    const waiting = watched().filter((d) => !live.has(d.target));
    // A wait that reaches 7 days wall-clock while production is still paused ends at Still paused (exit 6), never Deploy stuck or Deploy failed.
    const pausedTargets = waiting.filter((d) => clock.paused?.[d.target] !== undefined);
    if (now - clock.start > DEPLOY_PAUSE_CAP_MS && pausedTargets.length) {
      const liveNow = duties.filter((d) => live.has(d.target)).map((d) => `${d.target} ${live.get(d.target)}`);
      const blind = unread !== null ? `; no read of the deploy targets for ${minutes(now - unread)}` : "";
      const stopped = `This wait has lasted ${days(DEPLOY_PAUSE_CAP_MS)} and production is still paused; ${short} is on ${input.base} and will go out once the pause lifts (${pausedTargets.map((d) => `${d.target}: ${words(d.target)}${blind}`).join("; ")}).${liveNow.length ? ` Live: ${liveNow.join(", ")}.` : ""}`;
      clock.stuck = true;
      io.clock.save(clock);
      await io.block(`${stopped} Check the pause with \`cast line deploy status\`; once it lifts, the next deploy carries ${short}.`).catch(() => {});
      return { code: 6, line: stopped };
    }
    const overCap = capActiveMs(clock, now) > DEPLOY_WAIT_CAP_MS;
    const timedOut = (d: Duty) => {
      if (clock.paused?.[d.target] !== undefined) return false;
      const used = activeElapsedMs(clock, d.target, now);
      return used !== undefined && used > d.deadlineMs;
    };
    const missed = waiting.filter((d) => overCap || timedOut(d));
    if (missed.length) {
      const liveNow = duties.filter((d) => live.has(d.target)).map((d) => `${d.target} ${live.get(d.target)}`);
      const after = (d: Duty) => (timedOut(d) ? `after ${minutes(d.deadlineMs)}` : `after ${minutes(DEPLOY_WAIT_CAP_MS)}, the longest a run waits`);
      const blind = unread !== null ? `; no read of the deploy targets for ${minutes(now - unread)}` : "";
      const stuck = `Deploy stuck: ${missed.map((d) => `${d.target} is not live with ${short} ${after(d)} (last: ${words(d.target)}${blind})`).join("; ")}.${liveNow.length ? ` Live: ${liveNow.join(", ")}.` : ""}`;
      clock.stuck = true;
      io.clock.save(clock);
      const resend = missed.filter((d) => d.how !== "merge").map((d) => d.target);
      const fromMain = missed.filter((d) => d.how === "merge").map((d) => d.target);
      const how = [
        ...(resend.length ? [`Send ${fromMain.length ? resend.join(", ") : resend.length > 1 ? "them" : "it"} again from the Deploys page or with \`cast deploy ${resend.join(" ")}\`.`] : []),
        ...(fromMain.length ? [`Deploy ${fromMain.join(", ")} from a clean tree at ${short} on main, never from a checkout holding others' edits.`] : []),
      ];
      await io.block(`${stuck} ${how.join(" ")}`).catch(() => {});
      return { code: 5, line: stuck };
    }
    // Before a target can go out its own deadline has not started: the line says how long it has been held, and what
    // it will get once it can go.
    const clockOf = (d: Duty) => {
      const pausedAt = clock.paused?.[d.target];
      if (pausedAt !== undefined) {
        const banked = clock.elapsed?.[d.target] ?? 0;
        return banked > 0 ? `paused; ${minutes(banked)} of ${minutes(d.deadlineMs)} used` : `paused ${minutes(now - pausedAt)}, then ${minutes(d.deadlineMs)}`;
      }
      const used = activeElapsedMs(clock, d.target, now);
      return used !== undefined ? `${minutes(used)} of ${minutes(d.deadlineMs)}` : `held ${minutes(now - clock.start)}, then ${minutes(d.deadlineMs)}`;
    };
    const next = rows
      ? duties.map((d) => `${d.target}: ${live.has(d.target) ? `live in ${live.get(d.target)}` : words(d.target, clockOf(d))}`).join("; ")
      : `Cannot read the deploy targets (cast line deploy targets --json, from the server) for ${waiting.map((d) => d.target).join(", ")}; trying again (${minutes(now - clock.start)} in).`;
    if (next !== line) io.progress((line = next));
    if (input.once) return { code: 3, line };
    await io.sleep(input.intervalMs);
    // What the run sent lives in this process (its release and how it ended), so a run that sent a deploy stays on this CLI.
    if (!sent.size) await io.between?.({ clock, held: [...heldDeploys] });
  }
}

// ── the station, wired to this checkout ─────────────────────────────────────

export type AwaitDeployOptions = { sha?: string; merge?: string; base: string; branch?: string; interval: string; once?: boolean; run?: string; node?: string; task?: string; files?: string; except?: string; send?: string };

/** What `cast flow await-deploy` needs from flowCommand: a cast call and a server post. */
export type AwaitDeployEnv = {
  cwd: string;
  /** A cast call, run in `dir` (the directory a station still has) or else in `cwd`. */
  cast: (args: string[], dir?: string) => Promise<{ code: number; out: string; err: string }>;
  post: (path: string, body: Record<string, unknown>) => Promise<unknown>;
};

/** `cast flow await-deploy`: the deploy segment's parked station. Prints the verdict last and returns the exit code. */
export async function runAwaitDeploy(opts: AwaitDeployOptions, env: AwaitDeployEnv): Promise<number> {
  // Every read below goes where the repository still is: the run's checkout can be destroyed mid-wait (checkoutOrMain.ts).
  const here = (await import("./checkoutOrMain.js")).checkoutOrMain(env.cwd);
  // Taken first, so the binary it watches is the one this run started on, and a run resumed on a newer CLI
  // (stationReexec.ts) skips the reads below: it carries on from the merged commit and duties it was handed.
  const { stationCli } = await import("./stationReexec.js");
  const cli = stationCli();
  const back = cli.resumed<DeployPlace>();
  let merged: { sha: string; files: string[] };
  let plan: DeployDuties;
  if (back) ({ merged, plan } = back);
  else {
    const merge = opts.merge ? readMerge(opts.merge) : null;
    const sha = await mergedSha(opts, merge, (run) => env.post("/cli/workflow-runs/get", { run_id: run }));
    const fromRun = (opts.files ?? "").split(/\s+/).filter(Boolean);
    const read = await mergedCommit(here(), sha, opts.base, fromRun.length ? fromRun : merge?.files);
    // Exit 4 is Not merged; a station that could not read origin failed, and says why.
    if ("error" in read) { console.log(read.error); return read.unread ? 1 : 4; }
    merged = { sha: read.sha, files: [...read.files] };
    await recordMergedSha(opts, merged.sha, env.post, (l) => console.error(l));
    try { plan = await landedDuties(here(), merged, opts); } catch (err) { console.log(`Cannot read the deploy targets ${merged.sha.slice(0, 10)} declares: ${err instanceof Error ? err.message : String(err)}`); return 1; }
  }
  // A finished verdict on a commit never changes, so looking back for where main went red asks GitHub once per commit.
  const verdicts = new Map<string, MainCi>();
  const ciOf = async (at: string, gate: CiGate) => {
    const key = `${at} ${gate.runner ? `runner:${gate.runner}` : gate.workflow ?? "*"}`;
    const known = verdicts.get(key);
    if (known) return known;
    const verdict = await mainCiAt(here(), at, gate, undefined, (sha) => within(castCmd.cmd, [...castCmd.prefixArgs, "ci", "show", sha, "--json"], here(), CALL_MS));
    if (verdict.state === "passed" || verdict.state === "failed") verdicts.set(key, verdict);
    return verdict;
  };
  const clockFile = opts.merge ? path.join(path.dirname(opts.merge), "deploy-clock.json") : null;
  const { checkoutRepository } = await import("../checkoutWords.js");
  const repository = checkoutRepository(here());
  const { resolveCastInvocation } = await import("../castInvocation.js");
  const castCmd = resolveCastInvocation();

  const io: DeployWaitIO = {
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    mainHead: async () => {
      await waitAtMost(fetchRemote(here(), ["--quiet", "origin", opts.base]), CALL_MS);
      return (await gitTry(here(), ["rev-parse", `origin/${opts.base}`])) || null;
    },
    targets: async () => {
      const r = await within(castCmd.cmd, [...castCmd.prefixArgs, "line", "deploy", "targets", "--json"], here(), CALL_MS);
      try {
        const parsed = JSON.parse(r.out);
        const rows: DeployTargetRow[] = parsed.targets ?? [];
        const prods: Array<{ repository?: string; pause?: { reason?: string; at?: number } | null }> = parsed.productions ?? [];
        if (!prods.length) return rows;
        const single = prods.length === 1 ? prods[0] : null;
        return rows.map((row) => {
          const p = (row.repository ? prods.find((x) => x.repository === row.repository) : null) ?? single;
          if (!p) return row;
          return p.pause ? { ...row, paused: { reason: p.pause.reason, at: p.pause.at } } : { ...row, paused: null };
        });
      } catch { return null; }
    },
    carries: (deployed) => holds(here(), merged.sha, deployed),
    mainCi: ciOf,
    redSince: (at, gate) => redSinceWords({
      base: opts.base,
      open: async () => {
        if (!repository) return null;
        const answer = await Promise.race([
          env.post("/cli/main-red/open", { repository }).catch(() => null),
          new Promise<null>((r) => setTimeout(() => r(null), CALL_MS).unref?.()),
        ]) as { open?: MainRedPayload[] } | null;
        return Array.isArray(answer?.open) ? answer.open : null;
      },
      holds: async (culprit) => (await within("git", ["-C", here(), "merge-base", "--is-ancestor", culprit, at], here(), CALL_MS)).code === 0,
      walk: () => firstRed(here(), at, (c) => ciOf(c, gate)),
    }),
    statusPassed: async (at, context) => !!repository && statusIn(await within("gh", statusArgs(repository, at), here(), CALL_MS), context),
    send: (targets) => sendDetached(here(), targets, merged.sha, opts.merge ? path.dirname(opts.merge) : os.tmpdir()),
    here: (await import("../remote/device.js")).deviceId(),
    // Inside a run the waiting lines go to the station on the card, and only the verdict is the station's output,
    // which is what a stop and the session's end message quote. At a terminal every line prints.
    progress: (text) => {
      if (!opts.run) console.log(text);
      else if (opts.node) void env.post("/cli/workflow-runs/progress", { run_id: opts.run, current_node_id: opts.node, node_id: opts.node, node_status: "running", result_preview: text }).catch(() => {});
    },
    block: async (text) => { const on = process.env.change_id || opts.task; if (on) await env.cast((await import("./runNoteCmd.js")).noteCommand(on, text, "blocker"), here()); },
    clock: {
      // A handed clock first: without a merge file there is no clock file to read it back from.
      load: () => { if (back) return back.clock; try { return clockFile ? JSON.parse(fs.readFileSync(clockFile, "utf-8")) : null; } catch { return null; } },
      save: (c) => { if (clockFile) fs.writeFileSync(clockFile, `${JSON.stringify(c)}\n`); },
    },
    between: (wait) => cli.between({ ...wait, merged, plan } satisfies DeployPlace),
  };
  // A change that lands the repository's line profile or deploy targets republishes them beside the wait, from a clean
  // worktree of the merged commit, naming this checkout as where its targets' deploys run (republishLanded.ts).
  const publishIn = (dir: string, args: string[]) => within(castCmd.cmd, [...castCmd.prefixArgs, ...args, "--strict"], dir, PUBLISH_MS, { ...process.env, CODECAST_CWD: dir, CODECAST_PUBLISH_ROOT: here() });
  // `--strict` exits 3 with what the publishing cast would drop (lineProfileCommand.ts refuseUnknownKeys).
  const refusal = (r: { code: number; out: string }, dir: string): Published | null => {
    if (r.code !== 3) return null;
    try {
      const said = JSON.parse(r.out.trim().split("\n").pop() ?? "");
      if (said?.refused === "unknown_keys") return { republished: "refused", version: String(said.version), unknown: (said.unknown ?? []).map(String), needed: castVersionNeeded(dir) };
    } catch { /* not the refusal */ }
    return null;
  };
  const republished = !opts.once && landsConfig(merged.files)
    ? republishLanded(merged.sha, {
      tree: (fn) => withMergedTree(here(), merged.sha, fn),
      publish: async (dir) => {
        const profile = await publishIn(dir, ["line", "profile", "--publish", "--json"]);
        if (profile.code === 0) return { republished: "all" };
        const refusedProfile = refusal(profile, dir);
        if (refusedProfile) return refusedProfile;
        // A repository with no line profile still has its targets: publish those, and say the profile was not.
        const targets = await publishIn(dir, ["line", "deploy", "targets", "--publish", "--json"]);
        if (targets.code === 0) return { republished: "targets", why: `cast line profile --publish failed at ${merged.sha.slice(0, 7)}` };
        return refusal(targets, dir) ?? { republished: "none", why: `cast line profile --publish and cast line deploy targets --publish both failed at ${merged.sha.slice(0, 7)}` };
      },
    })
    : null;
  const result = await awaitDeploy({ sha: merged.sha, base: opts.base, plan, intervalMs: Math.max(5, Number(opts.interval) || 60) * 1000, once: opts.once, held: back?.held }, io);
  const note = republished ? await republished : null;
  console.log(note ? `${result.line} ${note}` : result.line);
  return result.code;
}

/** How long one publish may take. */
const PUBLISH_MS = 120_000;

/**
 * The run's duties for a merged commit, from the targets that commit declares: never the checkout's working tree or
 * the server's published list, either of which can still name a target the commit removed (an agent target, waited on
 * for 23h from Nov 20 after a repo dropped it).
 */
export async function landedDuties(cwd: string, merged: { sha: string; files: ReadonlyArray<string> }, opts: Pick<AwaitDeployOptions, "except" | "send">): Promise<DeployDuties> {
  const { commitTargets } = await import("../lineDeploy.js");
  const declared = await commitTargets(cwd, merged.sha);
  return deployDuties(declared.targets, merged.files, { except: (opts.except ?? "").split(/[\s,]+/).filter(Boolean), held: lineHeld(declared.line), send: opts.send === "release" });
}

/**
 * The commit the run merged: `--sha`, else the merge station's merge.json, else the merge recorded on the run
 * (`run.merge.sha`, which `cast line merge` writes without a merge.json). Undefined when none says so.
 */
export async function mergedSha(opts: Pick<AwaitDeployOptions, "sha" | "run">, merge: { sha?: string } | null, readRun: (run: string) => Promise<unknown>): Promise<string | undefined> {
  if (opts.sha) return opts.sha;
  if (merge?.sha) return merge.sha;
  if (!opts.run) return undefined;
  const read = (await readRun(opts.run).catch(() => null)) as { run?: { merge?: { sha?: string } } } | null;
  return read?.run?.merge?.sha || undefined;
}

/**
 * Put a merged sha this station found on origin's base on the run as its merge (landed.ts recordMerge), so the card reads
 * it as landed. A change merged by its own script writes merge.json and never posts the record; without this its run
 * at Deploy had no merge on it. Observed: it spends no merge allowance, and a merge the Merge station recorded stays.
 */
export async function recordMergedSha(opts: Pick<AwaitDeployOptions, "run" | "branch" | "base">, sha: string, post: AwaitDeployEnv["post"], log: (line: string) => void): Promise<"recorded" | "already" | "failed" | null> {
  if (!opts.run) return null;
  const { recordMerge } = await import("./landed.js");
  return recordMerge(post, { run_id: opts.run, sha, branch: opts.branch || sha, into: opts.base }, log);
}

function readMerge(file: string): { sha?: string; files?: string[] } | null {
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch { return null; }
}

/**
 * `cast deploy <targets> --carrying <sha>` in its own process group, its output in a log beside the run's files: a release
 * already sending (a CLI cut, an OTA) runs to its end even when the station stops waiting or is killed at its timeout.
 */
async function sendDetached(cwd: string, targets: string[], sha: string, logDir: string): Promise<{ code: number; last: string }> {
  const { resolveCastInvocation } = await import("../castInvocation.js");
  const { cmd, prefixArgs } = resolveCastInvocation();
  const log = path.join(logDir, `deploy-send-${sha.slice(0, 10)}.log`);
  const fd = fs.openSync(log, "a");
  const child = spawn(cmd, [...prefixArgs, "deploy", ...targets, "--carrying", sha], { cwd, env: process.env, detached: true, stdio: ["ignore", fd, fd] });
  fs.closeSync(fd);
  child.unref();
  const code = await new Promise<number>((resolve) => { child.on("error", () => resolve(1)); child.on("exit", (c) => resolve(c ?? 1)); });
  // Each sent target's result line, wherever the release printed it; else the release's last lines.
  const lines = fs.readFileSync(log, "utf-8").trim().split("\n").filter(Boolean);
  const own = lines.filter((l) => targets.some((t) => resultLine(l, t)));
  const last = (own.length ? own : lines.slice(-3)).map((l) => l.trim()).join(" | ");
  return { code, last: last || `exited ${code}` };
}
