// A change on its way to live (docs/architecture/changes.md): five stages
// that never change, Work, Check, Land, Deploy, Live, whatever carries the
// change (a shared checkout's uncommitted work, a branch with or without a pull
// request, a shared checkout's pass, a commit on main), and one `now`: the
// stage that holds it, its state there, the word a reader sees and its tone.
// This file is the only place a lifecycle word or tone is chosen. Pure, with
// relative imports only: the web, the phone, the CLI and a public share all
// read a change through it.
import type { DeployReach, ReachState, TargetReach } from "../contracts/deployReach";
import { ordinal } from "../contracts/workQueue";
import { deployElapsed } from "./elapsed";

export const CHANGE_STAGES = ["work", "check", "land", "deploy", "live"] as const;
export type ChangeStageId = (typeof CHANGE_STAGES)[number];

export const STAGE_LABEL: Record<ChangeStageId, string> = { work: "Work", check: "Check", land: "Land", deploy: "Deploy", live: "Live" };

/**
 * A stage's state. `active`: in motion. `waiting`: its turn in a queue. `you`: a person must act. `back`: sent back to
 * the session that wrote it. `failed`: stopped on a failure. `done`: passed. `skipped`: this change does not pass
 * through it (nothing deploys a repo without targets). `idle`: not reached. `stopped`: closed without landing, or a
 * person stopped it. `unknown`: whether it passed is not known, for one of the causes in UNREAD_LINE; never a pass.
 */
export type StageState = "idle" | "active" | "waiting" | "you" | "back" | "failed" | "done" | "skipped" | "stopped" | "unknown";

/** CH2: one palette for every surface. */
export type ChangeTone = "yellow" | "muted" | "blue" | "orange" | "red" | "green" | "dim";

/** What carries the change. Its glyph and name on the chip. */
export type ChangeVehicle =
  | { kind: "branch"; name: string; worktree?: string | null; pr?: number | null }
  | { kind: "pr"; number: number; branch?: string | null; title?: string | null }
  | { kind: "commit"; sha: string; branch?: string | null }
  /** A shared checkout's bundle: every session's uncommitted work, shipped in one pass. */
  | { kind: "pass"; folder: string; sessions: number; files: number };

export type ChangeWriter = { conversation_id: string | null; title: string | null; state: "working" | "idle" | "finished" };

/** Why a stage is unknown (CH2): still being read, this reader may not read it, or nobody recorded it. */
export type UnreadCause = "loading" | "unreadable" | "none";

/** Every state a run can put its change in (CH2's table). RUN_NOW below gives each its stage, word and tone. */
export const CHANGE_RUN_STATES = [
  "not_started", "starting", "checking", "reviewing", "fixing", "asks", "gate", "landing", "in_line", "main_red", "handed",
  "landing_unknown", "stopped", "machine_died", "cancelled", "deploy_held", "deploy_waiting", "deploying", "deploy_failed",
  "live", "deployed_unseen", "nothing_deploys",
] as const;
export type ChangeRunState = (typeof CHANGE_RUN_STATES)[number];

/** Where a change's run holds it, as runFacts.ts reads a run. */
export type ChangeRunFacts = {
  state: ChangeRunState;
  /** The stage its station belongs to: the one that found what is being fixed, or the one it stopped at. */
  stage: ChangeStageId;
  /** In flight: its state is what the change is doing. An ended run says how it was left. */
  live: boolean;
  /** This run put the change on main, or took it past there to a deploy. What any other run did says nothing of a landed change. */
  landed?: boolean;
  /** The viewer can answer it: the card, the session's question, the deploy's press. */
  mine?: boolean;
  /** Who it waits on or who stopped it, by name; a role as `@handle`. Null when nobody named them. */
  who?: string | null;
  /** The run itself ended by giving the change up, so no one stopped it and no one is owed it. */
  gave_up?: boolean;
  /** Its card could not be read, so whose answer it waits on is not known: it may be the viewer's own. */
  unheard?: boolean;
  /** When this state began. */
  since?: number | null;
  /** Its place in line for the landing, the holder first. */
  place?: number | null;
  /** The station it can resume at; null when it has to run again. */
  resume_at?: string | null;
  /** Why, in a sentence, for the stage's hover line. */
  why?: string | null;
  /** It stopped, and somebody has it or it waits for something: no reader needs to act on it (runFacts.ts owedBy). */
  owed?: { by: "session" | "itself" | "blocked"; why: string } | null;
};

export type ChangeFacts = {
  vehicle: ChangeVehicle;
  /** Closed without landing: a pull request closed unmerged, a branch deleted, a pass abandoned, or its record dropped by a person (`reason`). */
  closed?: { at: number; reason?: "dropped" } | null;
  /** The flow run that speaks for it. In flight it outranks the pull request; a landing or a close outranks it. */
  run?: ChangeRunFacts | null;
  /** A later commit on main took it out again. */
  reverted?: { at: number; sha?: string | null } | null;
  /**
   * The stages nothing readable speaks for, and why: each reads unknown, never passed. `land`: a run the reader cannot
   * see may be at it, so nobody is told that its review or its landing is their turn.
   */
  unread?: Partial<Record<"work" | "check" | "land", UnreadCause>> | null;
  work?: {
    /** Uncommitted files. */
    uncommitted: number;
    /** Commits main lacks; null when unknown. */
    ahead: number | null;
    /** On the remote (or handed to a pass): the checkout no longer holds it alone. */
    pushed: boolean;
    writers: ReadonlyArray<ChangeWriter>;
  } | null;
  check?: {
    ci: "none" | "pending" | "success" | "failure";
    /** Failing check names, when red. */
    failing?: ReadonlyArray<string>;
    /** CI passed and how many ran, for the hover line. */
    passed?: number | null;
    /** `required`: a person owes a review nobody has given. */
    /** `fixed`: the reviewer asked for changes, and the run fixed them and went on without a second review. */
    review: "none" | "required" | "approved" | "changes" | "fixed";
    /** CI that ran on main after the change landed (a direct push): Check reads it, after Land. */
    after_land?: boolean;
  } | null;
  land?: {
    /** `unknown`: something says it merged and nothing found it on main. */
    state: "none" | "conflict" | "behind" | "landed" | "unknown";
    sha?: string | null;
    at?: number | null;
    how?: "merged" | "pushed" | "pass" | null;
  } | null;
  /** A draft pull request: its author is still at it, so nobody else's turn has come. */
  draft?: boolean;
  /** GitHub's auto-merge is on: it lands itself once its requirements pass. */
  auto_merge?: boolean;
  /**
   * Whether its reach was read. Only `read` with no target says nothing deploys it. Left out: read when `reach` is
   * there, else nobody recorded it.
   */
  reach_read?: "read" | UnreadCause;
  /** Merged: how far it has gone toward production (deploys.md DP16); null when it touches no target or is not read. */
  reach?: DeployReach | null;
  /** The repository has deploy targets at all; false: landing is the end. */
  deploys?: boolean;
};

/** `line`: the stage's sentence on hover. `short`: two words at most, for a cell of the lifecycle grid. */
export type LifecycleStage = { id: ChangeStageId; label: string; state: StageState; line: string | null; short: string | null };

/** The one thing to do about a now (CH2's last column): each surface says it in its own button. */
export type ChangeAction =
  | "answer" | "session" | "resume" | "ship_again" | "main_run" | "role" | "attempt" | "press_deploy" | "deploy" | "revert";

export type LifecycleNow = {
  stage: ChangeStageId;
  state: StageState;
  /** The words after the name, at most three. A now in motion reads its elapsed time from `since` (nowElapsed). */
  word: string;
  /** A quieter second word the chip shows after a `·`: `1 of 2 live`, a failing check's name. */
  detail: string | null;
  /** Nothing is moving it: not shipped, or pushed and not checked. It waits on whoever picks it up, and folds away. */
  parked?: true;
  tone: ChangeTone;
  /** When the now began, for its elapsed time; null when settled. */
  since: number | null;
  /** The one action it offers; absent when there is none, or when the change's own page is where it is done. */
  action?: ChangeAction;
};

export type Lifecycle = { vehicle: ChangeVehicle; stages: LifecycleStage[]; now: LifecycleNow };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The stage state each tone reads as, for a now whose tone follows its state. */
const STATE_TONE: Record<StageState, ChangeTone> = {
  active: "yellow",
  waiting: "muted",
  you: "blue",
  back: "orange",
  failed: "red",
  done: "green",
  skipped: "muted",
  idle: "muted",
  stopped: "dim",
  unknown: "dim",
};

/** The line of a stage nothing speaks for. */
export const UNREAD_LINE: Record<UnreadCause, string> = {
  loading: "Still being read",
  unreadable: "You can't read this",
  none: "Nobody recorded this",
};
/** The same, for how far a landed change has gone. */
const UNREAD_REACH: Record<UnreadCause, string> = {
  loading: "Reading its deploys",
  unreadable: "You can't read its deploys",
  none: "Nobody recorded its deploys",
};

type RunNow = { stage?: ChangeStageId; state: StageState; word: string; tone?: ChangeTone; detail?: string | null; action?: ChangeAction };

const possessive = (who: string) => `${who}'s`;
const asRole = (who: string) => (who.startsWith("@") ? who : `@${who}`);
/** What a run that ended short of its change offers. Once the change is on main, or the run says it landed, another run would land nothing. */
const goOn = (r: ChangeRunFacts, landed: boolean): ChangeAction => (r.resume_at ? "resume" : landed || r.landed ? "attempt" : "ship_again");

/** A run that stopped by itself: a failure only while nobody has it. */
const stoppedNow = (r: ChangeRunFacts, landed: boolean, detail: string | null = null): RunNow => {
  const action = goOn(r, landed);
  switch (r.owed?.by) {
    case "session": return { state: "back", word: "stopped", detail: "a session has it", action };
    case "itself": return { state: "waiting", word: "stopped", detail: "restarts by itself", action };
    case "blocked": return { state: "waiting", word: "stopped", detail: r.owed.why.charAt(0).toLowerCase() + r.owed.why.slice(1), action };
    default: return { state: "failed", word: "stopped", detail, action };
  }
};

/** CH2's table: what each run state reads as. `stage` is left out where the run's own stage holds it. */
const RUN_NOW: Record<ChangeRunState, (r: ChangeRunFacts, landed: boolean) => RunNow> = {
  not_started: () => ({ stage: "work", state: "idle", word: "not started" }),
  starting: () => ({ stage: "work", state: "active", word: "starting" }),
  checking: () => ({ stage: "check", state: "active", word: "checking" }),
  reviewing: () => ({ stage: "check", state: "active", word: "reviewing" }),
  fixing: () => ({ state: "back", word: "fixing", action: "session" }),
  asks: (r) => (r.mine ? { state: "you", word: "asks you", action: "answer" } : { state: "waiting", word: `asks ${r.who ?? "a person"}` }),
  gate: (r) => (r.mine ? { stage: "land", state: "you", word: "your call", action: "answer" } : { stage: "land", state: "waiting", word: r.unheard ? "waits for approval" : `${possessive(r.who ?? "someone")} call` }),
  landing: () => ({ stage: "land", state: "active", word: "landing" }),
  in_line: (r) => ({ stage: "land", state: "waiting", word: "in line", detail: r.place ? ordinal(r.place) : null }),
  main_red: () => ({ stage: "land", state: "waiting", word: "main is red", action: "main_run" }),
  handed: (r) => ({ stage: "land", state: "waiting", word: `with ${r.who ? asRole(r.who) : "a person"}`, ...(r.who ? { action: "role" as const } : {}) }),
  landing_unknown: () => ({ stage: "land", state: "unknown", word: "landing unknown", action: "attempt" }),
  stopped: (r, landed) => stoppedNow(r, landed),
  machine_died: (r, landed) => stoppedNow(r, landed, "its machine died"),
  cancelled: (r, landed) => ({ state: "stopped", tone: "muted", ...(r.gave_up ? { word: "given up" } : { word: `stopped by ${r.who ?? "someone"}` }), action: landed || r.landed ? "attempt" : "ship_again" }),
  deploy_held: (r) => (r.mine ? { stage: "deploy", state: "you", word: "deploy held", action: "press_deploy" } : { stage: "deploy", state: "waiting", word: "deploy held", detail: r.who ?? null }),
  deploy_waiting: () => ({ stage: "deploy", state: "waiting", word: "not live yet" }),
  deploying: () => ({ stage: "deploy", state: "active", word: "deploying" }),
  deploy_failed: () => ({ stage: "deploy", state: "failed", word: "deploy failed", action: "deploy" }),
  live: () => ({ stage: "live", state: "done", word: "live" }),
  // A landed change reads these two through its reach, and one not landed as a landing nobody confirmed.
  deployed_unseen: () => ({ stage: "deploy", state: "unknown", word: "on main", tone: "muted" }),
  nothing_deploys: () => ({ stage: "land", state: "done", word: "landed" }),
};

/** The name a vehicle reads as on its chip. */
export function vehicleName(v: ChangeVehicle): string {
  switch (v.kind) {
    case "branch": return v.name;
    case "pr": return `#${v.number}`;
    case "commit": return v.sha.slice(0, 7);
    case "pass": return `${v.folder.split("/").filter(Boolean).pop() ?? v.folder} checkout`;
  }
}

function liveCount(targets: ReadonlyArray<TargetReach>) {
  return { live: targets.filter((t) => t.state === "live").length, of: targets.length };
}

/** Each target's one line: `backend live · web deploying`. */
function reachLine(reach: DeployReach): string {
  return reach.targets.map((t) => `${t.target} ${REACH_WORD[t.state]}`).join(" · ");
}

const REACH_WORD: Record<ReachState, string> = {
  live: "live",
  going_out: "deploying",
  queued: "queued",
  failed: "failed",
  rolled_back: "rolled back",
  waiting: "not live yet",
};

function workLine(f: ChangeFacts): string | null {
  const w = f.work;
  if (!w) return null;
  const bits: string[] = [];
  if (w.uncommitted) bits.push(`${plural(w.uncommitted, "file")} uncommitted`);
  if (w.ahead) bits.push(`${plural(w.ahead, "commit")} ahead`);
  if (w.pushed && !w.uncommitted) bits.push("pushed");
  return bits.join(" · ") || null;
}

function checkLine(f: ChangeFacts): string | null {
  const c = f.check;
  if (!c) return null;
  const ci =
    c.ci === "failure" ? (c.failing?.length ? `${c.failing.join(", ")} failed` : "CI failed")
    : c.ci === "pending" ? "CI running"
    : c.ci === "success" ? (c.passed ? `${plural(c.passed, "check")} passed` : "CI passed")
    : null;
  const review = c.review === "approved" ? "review passed" : c.review === "changes" ? "review asked for changes" : c.review === "fixed" ? "findings fixed" : c.review === "required" ? "waiting for a reviewer" : null;
  const bits = [ci, review].filter(Boolean) as string[];
  if (c.after_land) bits.push("after it landed");
  return bits.join(" · ") || null;
}

function landLine(f: ChangeFacts): string | null {
  const l = f.land;
  if (!l) return null;
  if (l.state === "landed") {
    const how = l.how === "pushed" ? "Pushed to main" : l.how === "pass" ? "Shipped with the checkout" : "Merged";
    return l.sha ? `${how} as ${l.sha.slice(0, 7)}` : how;
  }
  return ({ none: null, conflict: "Conflicts with main", behind: "Behind main", unknown: "Merged, and not found on main" } as const)[l.state];
}

const parked = (l: Lifecycle): Lifecycle => ({ ...l, now: { ...l.now, parked: true } });

/** Each stage's two words for a grid cell: what the change holds there. */
function stageShorts(f: ChangeFacts): Record<ChangeStageId, string | null> {
  const w = f.work, c = f.check, l = f.land, r = f.reach;
  const work = !w ? null : w.uncommitted ? plural(w.uncommitted, "file") : w.ahead ? plural(w.ahead, "commit") : w.pushed ? "pushed" : null;
  const check = !c ? null
    : c.ci === "failure" ? (c.failing?.length === 1 ? c.failing[0] : "failed")
    : c.review === "changes" ? "changes asked"
    : c.ci === "pending" ? "running"
    : c.ci === "success" ? (c.passed ? `${c.passed} passed` : "passed")
    : c.review === "approved" || c.review === "fixed" ? "reviewed" : null;
  const land = !l ? null : l.state === "landed" ? (l.sha ? l.sha.slice(0, 7) : "on main") : l.state === "none" || l.state === "unknown" ? null : landLine(f)?.toLowerCase() ?? null;
  const one = r?.targets.length === 1 ? r.targets[0].target : null;
  const deploy = !r ? null : one ?? `${r.targets.length} targets`;
  const live = !r ? null : one ? (r.targets[0].state === "live" ? one : null) : `${r.targets.filter((t) => t.state === "live").length} of ${r.targets.length}`;
  return { work, check, land, deploy, live };
}

/** A run at its round: checking, fixing, waiting on a person or landing. */
const IN_ROUND: ReadonlySet<ChangeRunState> = new Set(["checking", "reviewing", "fixing", "asks", "gate", "landing", "in_line", "main_red"]);
const ENDED_SHORT: ReadonlySet<ChangeRunState> = new Set(["stopped", "machine_died", "cancelled"]);
/** What a run says of a deploy that no deploy record speaks for yet. */
const AT_DEPLOY: ReadonlySet<ChangeRunState> = new Set(["stopped", "machine_died", "cancelled", "deploy_held", "deploy_waiting", "deploying", "deploy_failed"]);
const FOR_DEPLOY: ReadonlySet<ChangeRunState> = new Set(["deploy_held", "deploy_waiting", "deploying"]);
/** A reach that says where the change is whatever its run was doing: a deploy has it, or it is out. */
const REACH_SPEAKS: ReadonlySet<ReachState> = new Set(["live", "going_out", "queued"]);
/** Ends only a landed change reaches. */
const CLAIMS_LANDED: ReadonlySet<ChangeRunState> = new Set(["live", "deployed_unseen", "nothing_deploys"]);

/** The change's stages and its now. */
export function changeLifecycle(f: ChangeFacts): Lifecycle {
  const states: Record<ChangeStageId, StageState> = { work: "idle", check: "idle", land: "idle", deploy: "idle", live: "idle" };
  const lines: Record<ChangeStageId, string | null> = { work: workLine(f), check: checkLine(f), land: landLine(f), deploy: null, live: null };
  const shorts = stageShorts(f);
  const set = (upTo: ChangeStageId) => {
    for (const id of CHANGE_STAGES) {
      if (id === upTo) return;
      states[id] = "done";
    }
  };
  const done = (now: LifecycleNow): Lifecycle => {
    for (const id of ["work", "check"] as const) {
      const why = f.unread?.[id];
      // A stage nothing speaks for is not a stage it passed.
      if (why && states[id] === "done") { states[id] = "unknown"; lines[id] ??= UNREAD_LINE[why]; }
    }
    return { vehicle: f.vehicle, stages: CHANGE_STAGES.map((id) => ({ id, label: STAGE_LABEL[id], state: states[id], line: lines[id], short: shorts[id] })), now };
  };
  const result = (stage: ChangeStageId, state: StageState, word: string, since: number | null = null, tone: ChangeTone = STATE_TONE[state], detail: string | null = null, action?: ChangeAction): Lifecycle => {
    set(stage);
    states[stage] = state;
    return done({ stage, state, word, tone, since, detail, ...(action ? { action } : {}) });
  };

  const land = f.land ?? { state: "none" as const };
  const check = f.check ?? null;
  const work = f.work ?? null;
  const run = f.run ?? null;
  const landed = land.state === "landed";
  /** The change where its run holds it. Until it is on main, a run past Land is still landing it or stopped short of it. */
  const byRun = (r: ChangeRunFacts): Lifecycle => {
    const n = RUN_NOW[r.state](r, landed);
    let stage = n.stage ?? r.stage;
    if (!landed && (stage === "deploy" || stage === "live")) stage = "land";
    if (r.why) lines[stage] = r.why;
    return result(stage, n.state, n.word, r.since ?? null, n.tone, n.detail ?? null, n.action);
  };
  const touchesNothing = (line: string): Lifecycle => {
    states.deploy = "skipped";
    states.live = "skipped";
    lines.deploy = line;
    return result("land", "done", "landed");
  };

  // Merged: the rest is deploy reach.
  if (landed) {
    // CI that ran after a direct push still says what main thinks of it.
    if (check?.after_land && check.ci === "failure") {
      states.land = "done";
      return result("check", "failed", "red on main");
    }
    const reach = f.reach?.targets.length ? f.reach : null;
    const read = reach ? "read" : f.reach_read ?? (f.deploys === false ? "read" : "none");
    if (f.reverted) {
      const line = f.reverted.sha ? `Reverted by ${f.reverted.sha.slice(0, 7)}` : "Reverted on main";
      const wasLive = reach?.state === "live" || (!reach && run?.state === "live");
      if (reach) lines.deploy = reachLine(reach);
      lines[wasLive ? "live" : "land"] = line;
      if (!wasLive && !reach && read === "read") states.deploy = states.live = "skipped";
      return result(wasLive ? "live" : "land", "back", "reverted", null, undefined, null, "revert");
    }
    // The run that landed it went back to work on it: a fix for the deploy goes round Check and lands again. A run that
    // never landed it was overtaken by whoever did, and a deploy that has the change says more than either.
    const itsOwn = !!run && (!!run.landed || run.stage === "deploy" || run.stage === "live");
    if (run && itsOwn && !(reach && REACH_SPEAKS.has(reach.state)) && (run.live ? IN_ROUND.has(run.state) : ENDED_SHORT.has(run.state) && run.stage === "check")) {
      states.land = "done";
      return byRun(run);
    }
    // A run left after its landing was on its way to Deploy.
    const after = run && (itsOwn || !ENDED_SHORT.has(run.state)) ? { ...run, stage: "deploy" as const } : null;
    if (!reach) {
      if (read === "loading" && after?.state !== "deploying") {
        lines.deploy = UNREAD_REACH.loading;
        return result("deploy", "unknown", "on main", null, "muted");
      }
      if (after?.state === "live") {
        states.deploy = "done";
        lines.live = "Its run saw it live";
        return byRun(after);
      }
      if (after?.state === "nothing_deploys") {
        const line = "Its run found nothing to deploy";
        if (read === "read") return touchesNothing(line);
        // Only a reach that was read says nothing deploys it. The run's word alone does not finish the change.
        lines.deploy = line;
        return result("deploy", "unknown", "on main", null, "muted");
      }
      if (after?.state === "deployed_unseen") {
        lines.deploy = after.why ?? "Deployed, and nobody saw it running";
        return result("deploy", "unknown", "on main", null, "muted");
      }
      if (after && AT_DEPLOY.has(after.state)) return byRun(after);
      if (read === "read") return touchesNothing(f.deploys === false ? "This repository deploys nothing" : "Touches nothing a target deploys");
      lines.deploy = UNREAD_REACH[read];
      return result("deploy", "unknown", "on main", null, "muted");
    }
    lines.deploy = reachLine(reach);
    const { live, of } = liveCount(reach.targets);
    const lead = reach.targets.find((t) => t.state === reach.state);
    const at = lead?.deploy?.at ?? null;
    const partial = of > 1 && live > 0 ? `${live} of ${of} live` : null;
    switch (reach.state) {
      case "live":
        states.deploy = "done";
        lines.live = of > 1 ? `Live on all ${of} targets` : `Live on ${reach.targets[0]?.target ?? "its target"}`;
        return result("live", "done", "live");
      case "going_out": return result("deploy", "active", "deploying", at, "yellow", partial);
      case "queued": return result("deploy", "waiting", "deploy queued", at);
      case "failed": return result("deploy", "failed", "deploy failed", null, undefined, null, "deploy");
      case "rolled_back":
        states.deploy = "done";
        lines.live = "Was live, then rolled back";
        return result("live", "back", "rolled back", null, undefined, null, "deploy");
      case "waiting":
        // No deploy record holds it yet: its run says more, unless a person only stopped the run, which its deploy does not need.
        if (after && AT_DEPLOY.has(after.state) && after.state !== "cancelled" && after.state !== "deploy_waiting") return byRun(after);
        return result("deploy", "waiting", "not live yet", null, "muted", partial);
    }
  }

  /** Where the pull request alone would hand the change to a person, and a run this reader cannot see may be at it. */
  const unseen = (stage: ChangeStageId, why: UnreadCause): Lifecycle => {
    lines[stage] = [lines[stage], UNREAD_LINE[why]].filter(Boolean).join(" · ");
    return result(stage, "unknown", "unknown");
  };
  const hidden = f.unread?.land;

  if (f.closed) {
    // Stopped where it was: the stages before stay as they were reached.
    const at: ChangeStageId = check && check.ci !== "none" ? "check" : "work";
    // A person dropped it. Otherwise its pull request ended, which a run still at it outlives: while one this reader cannot see may be, nobody can say.
    const why = f.closed.reason;
    if (!why && !run?.live && hidden) return unseen(at, hidden);
    if (why || !run?.live) {
      const stood = run ? RUN_NOW[run.state](run, false).stage ?? run.stage : at;
      const stage = stood === "deploy" || stood === "live" ? "land" : stood;
      return result(stage, "stopped", why ?? "closed");
    }
  }

  // A run speaks for its change until the change lands or closes. One that ended live or done with no landing to show
  // cannot say where the change is.
  if (run) return byRun(CLAIMS_LANDED.has(run.state) || (!run.live && FOR_DEPLOY.has(run.state)) ? { ...run, state: "landing_unknown" } : run.live && FOR_DEPLOY.has(run.state) ? { ...run, state: "landing" } : run.state === "deploy_failed" ? { ...run, state: "stopped" } : run);

  // On its way to main.
  if (land.state === "unknown") return result("land", "unknown", "landing unknown");
  if (land.state === "conflict") return result("land", "back", "conflicts");
  if (land.state === "behind" && check?.ci !== "failure") return result("land", "back", "behind main");

  if (f.draft && check?.ci !== "failure") return result("check", "waiting", "draft");
  if (check && (check.ci !== "none" || check.review !== "none")) {
    if (check.ci === "failure") return result("check", "failed", "checks failed", null, "red", check.failing?.length === 1 ? check.failing[0] : null);
    if (check.review === "changes") return result("check", "back", "changes asked");
    if (check.ci === "pending") return result("check", "active", "checking");
    if (check.review === "required") return hidden ? unseen("check", hidden) : result("check", "you", "needs review");
    // Checks passed and nothing is landing it yet: auto-merge lands it on its own, else a person does.
    return f.auto_merge ? result("land", "active", "landing") : hidden ? unseen("land", hidden) : result("land", "you", "ready to land");
  }

  if (work) {
    const working = work.writers.some((w) => w.state === "working");
    if (working) return result("work", "active", "editing");
    if (work.pushed && !work.uncommitted) return hidden ? unseen("check", hidden) : parked(result("check", "idle", "not checked", null, "muted"));
    if (work.uncommitted || work.ahead) {
      const idle = work.writers.some((w) => w.state === "idle");
      if (idle) return result("work", "waiting", "between turns");
      // Nobody is at it and nothing is taking it out: it waits on whoever ships it, which is nobody's turn by itself.
      // A run nobody has read may be taking it out, though.
      return hidden ? unseen("check", hidden) : parked(result("work", "waiting", "not shipped"));
    }
    // How much it holds is not known, and a session is still on it: that session has the next move.
    if (work.ahead === null && !work.pushed && !hidden && work.writers.some((w) => w.state === "idle")) return result("work", "waiting", "between turns");
  }
  const missing = f.unread?.check ? "check" : f.unread?.work ? "work" : null;
  if (missing) {
    lines[missing] ??= UNREAD_LINE[f.unread![missing]!];
    return result(missing, "unknown", "unknown");
  }
  return result("work", "idle", "nothing yet", null, "dim");
}

/** How long a now in motion or in a queue has lasted (`6m`), the chip's time after its word; null for any other. */
export function nowElapsed(n: LifecycleNow, at: number): string | null {
  return n.since != null && (n.state === "active" || n.state === "waiting") ? deployElapsed(at - n.since) : null;
}

/**
 * Whether a change has stopped moving: live, landed with nothing to deploy, reverted, or closed. Settled chips stop
 * ticking. One a person stopped is still open while it can be shipped again.
 */
export const lifecycleSettled = (l: Lifecycle) => l.now.state === "done" || (l.now.state === "stopped" && l.now.action !== "ship_again") || l.now.action === "revert";
