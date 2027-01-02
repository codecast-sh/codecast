// What /changes/chg-N draws, worked out from the change as this reader may see it (docs/architecture/changes.md CH12):
// where its code is read from, which stage each attempt and note belongs to, what a later change did to it, and what a
// Drop would undo. It words no status: those are changeLifecycle's. Pure, with relative imports only.
import { changeLifecycle, changeRunFacts, changeStageOfNode, pullRequestFacts, speakingRun, UNREAD_LINE, type ChangeFacts, type ChangeStageId, type Lifecycle, type LifecycleNow, type LifecycleStage, type StageState, type UnreadCause } from "@codecast/shared/changeLifecycle";
import { isPrivateLink, type CodeChangeCommit, type CodeChangeDecision, type CodeChangeDetail, type CodeChangeNote, type CodeChangePull, type CodeChangeReview, type CodeChangeRow, type CodeChangeRun, type CodeChangeSession, type CodeChangeWriter, type PrivateRun } from "@codecast/shared/contracts/codeChange";
import { reachName, type TargetReach } from "@codecast/shared/contracts/deployReach";
import { LIVE_RUN_STATUSES, verdictStation } from "@codecast/shared/contracts/shipRun";
import { optionVerdict } from "@codecast/shared/contracts/changeCard";
import type { ReportStep } from "../line/runReport";
import type { SessionAsk } from "../ship/sessionAsk";
import { codeChangeOpen, codeChangeSettledAt, type CodeChangeView } from "./record";

/** A linked row this reader may see, else null. */
export const seen = <T extends object>(row: T | { private: true } | null | undefined): T | null => (row && !isPrivateLink(row) ? (row as T) : null);

// ── the attempts ─────────────────────────────────────────────────────────────

export type Attempts = {
  /** The run that speaks for the change. */
  speaks: CodeChangeRun | null;
  /** The others this reader may open, newest first. */
  older: CodeChangeRun[];
  /** Runs this reader may not see: only whether each is still going. */
  unseen: PrivateRun[];
};

export function attemptsOf(change: Pick<CodeChangeView, "runs">): Attempts {
  const runs = (change.runs ?? []).filter((r): r is CodeChangeRun => !isPrivateLink(r)).sort((a, b) => b.created_at - a.created_at);
  const speaks = speakingRun(runs);
  return { speaks, older: runs.filter((r) => r !== speaks), unseen: (change.runs ?? []).filter((r): r is PrivateRun => isPrivateLink(r)) };
}

/** The stage an attempt's row sits in: Land once it got there, else Check. */
export function stageOfAttempt(run: CodeChangeRun): "check" | "land" {
  if (run.landing || run.merge) return "land";
  const stage = changeRunFacts(run)?.stage;
  return stage === "land" || stage === "deploy" || stage === "live" ? "land" : "check";
}

export const runGoing = (run: Pick<CodeChangeRun, "status">): boolean => LIVE_RUN_STATUSES.has(run.status);

/** What happens next to a change whose run stopped: who has it, or what it waits for. Null while its run goes on and once it landed or closed. */
export function nextOf(change: Pick<CodeChangeView, "runs" | "landed_at" | "closed_at">): { why: string; session: CodeChangeSession | null } | null {
  const run = attemptsOf(change).speaks;
  if (!run?.owed || run.status !== "failed" || change.landed_at || change.closed_at) return null;
  // The now above it says that it stopped.
  const why = run.owed.why.replace(/^Its run stopped, and (.)/, (_, c: string) => c.toUpperCase());
  // One that waits is opened by what it waits for, which the words name.
  return { why, session: run.owed.by === "blocked" ? null : seen<CodeChangeSession>(run.owed.session) };
}

/** The card a run asked that somebody answered: it folds into Land, the stage it settled. One withdrawn or set aside was answered by nobody. */
export function settledCard(change: Pick<CodeChangeView, "runs">): string | null {
  const { speaks, older } = attemptsOf(change);
  const run = [speaks, ...older].find((r) => r?.gate_decision_id && r.gate_decision_status === "answered");
  return run?.gate_decision_id ?? null;
}

/** The card that is open on it: its record's own, else the one its run waits at. */
export function openCard(change: Pick<CodeChangeView, "runs" | "decision">): string | null {
  const card = seen<CodeChangeDecision>(change.decision);
  if (card) return card._id;
  const run = attemptsOf(change).speaks;
  return run && run.status === "paused" && run.gate_decision_id && (run.gate_decision_status ?? "pending") === "pending" ? run.gate_decision_id : null;
}

/**
 * The card this reader answers when the now is theirs: what the session shipping it asked them, which the change's own
 * record does not name, else the one open on the change.
 */
export const cardToAnswer = (change: Pick<CodeChangeView, "runs" | "decision">, ask: SessionAsk | null): string | null =>
  (ask?.open && ask.mine ? ask.id : openCard(change));

/** Somebody else's open card, and the stage it holds: Land for the run's own gate, else where the change stands. */
export function cardElsewhere(change: Pick<CodeChangeView, "runs" | "decision">, ask: SessionAsk | null, now: LifecycleNow): { id: string; stage: ChangeStageId } | null {
  if (now.action === "answer") return null;
  const id = ask?.open ? ask.id : openCard(change);
  if (!id) return null;
  return { id, stage: attemptsOf(change).speaks?.gate_decision_id === id ? "land" : now.stage };
}

// ── the notes ────────────────────────────────────────────────────────────────

/**
 * The stage a note belongs to: a review to Check, one a run left to the stage that run was at, and one nobody's run left
 * to where the change stood when it was written.
 */
export function stageOfNote(note: Pick<CodeChangeNote, "kind" | "created_at" | "run_id">, change: Pick<CodeChangeRow, "started_at" | "landed_at"> & Pick<CodeChangeView, "runs">): ChangeStageId {
  if (note.kind === "review") return "check";
  const run = note.run_id ? (change.runs ?? []).find((r): r is CodeChangeRun => !isPrivateLink(r) && r._id === note.run_id) : undefined;
  if (run) {
    const at = run.node_statuses
      .filter((n) => n.started_at && n.started_at <= note.created_at && n.node_id !== "start")
      .sort((a, b) => b.started_at! - a.started_at!)[0];
    if (at) return changeStageOfNode(at.node_id, at.label);
  }
  if (change.landed_at && note.created_at >= change.landed_at) return "deploy";
  return note.run_id ? "check" : "work";
}

export function notesByStage(change: CodeChangeView): Record<ChangeStageId, CodeChangeNote[]> {
  const out: Record<ChangeStageId, CodeChangeNote[]> = { work: [], check: [], land: [], deploy: [], live: [] };
  for (const note of [...(change.notes ?? [])].sort((a, b) => b.created_at - a.created_at)) out[stageOfNote(note, change)].push(note);
  return out;
}

// ── the deploys ──────────────────────────────────────────────────────────────

/** What each target runs now: this change's version, or the one it went back to. */
export const liveRows = (change: Pick<CodeChangeView, "reach">) =>
  (change.reach?.targets ?? []).flatMap((x) => {
    const at = x.state === "live" ? x.deploy : x.state === "rolled_back" ? x.now : null;
    return at ? [{ target: x.target, name: reachName(x), back: x.state === "rolled_back", at }] : [];
  });

/** One target's word and tone: what the lifecycle says of a change that goes to this target alone. */
export const targetNow = (target: TargetReach): LifecycleNow =>
  changeLifecycle({ vehicle: { kind: "commit", sha: target.deploy?.sha ?? "" }, land: { state: "landed" }, reach: { state: target.state, sha: null, targets: [target] } }).now;

// ── what a stage opens to ────────────────────────────────────────────────────

/** The speaking run's stations by the stage each is drawn in. `listed`: the deploy's targets are drawn, which say more than its station does. */
export function stationsByStage(steps: ReadonlyArray<ReportStep>, listed: boolean): Record<"check" | "land" | "deploy", ReportStep[]> {
  const by: Record<"check" | "land" | "deploy", ReportStep[]> = { check: [], land: [], deploy: [] };
  for (const s of steps) {
    const stage = changeStageOfNode(s.id, s.label);
    if ((stage === "deploy" && !listed) || stage === "check" || stage === "land") by[stage].push(s);
  }
  return by;
}

/** A stage's line as these facts alone word it. */
const lineOf = (facts: Partial<ChangeFacts>, id: ChangeStageId): string | null =>
  changeLifecycle({ vehicle: { kind: "commit", sha: "" }, ...facts }).stages.find((s) => s.id === id)?.line ?? null;

const ROUND = (["none", "pending", "success", "failure"] as const).flatMap((ci) => (["none", "approved", "changes", "fixed"] as const).map((review) => [`${ci}:${review}`, lineOf({ check: { ci, review } }, "check")] as const));
/** Whether a line only adds up the CI and the review these steps already say one by one. */
export const saysTheRound = (line: string, steps: ReadonlyArray<Pick<ReportStep, "id">>): boolean =>
  ROUND.some(([key, words]) => words === line && (key.startsWith("none:") || steps.some((s) => verdictStation(s.id) === "ci")) && (key.endsWith(":none") || steps.some((s) => verdictStation(s.id) === "review")));

/** A reviewer's verdict as Check words it, and its glyph's state. */
export const REVIEW_SAYS = {
  approved: { words: "Approved", state: "done" }, changes_requested: { words: "Changes asked", state: "back" },
} as const satisfies Record<CodeChangeReview["state"], { words: string; state: StageState }>;

/** The pull request whose own checks Check lists. */
export const listedChecks = (change: Pick<CodeChangeView, "pr">): CodeChangePull | null => {
  const pr = seen<CodeChangePull>(change.pr);
  return pr?.checks?.length ? pr : null;
};

/**
 * The line a stage opens with, or null where what is drawn under it says the same: the checks as rows, each target's
 * deploy, what each target runs, the commits it landed as, a person's stop the now already names.
 */
export function lineFor(stage: LifecycleStage, change: CodeChangeView, now: LifecycleNow): string | null {
  const { line } = stage;
  if (!line || /^Cancelled by user\b/.test(line)) return null;
  if (stage.id === "check") {
    const pr = listedChecks(change);
    const check = pr && pullRequestFacts(pr).check;
    if (!check || line !== lineOf({ check }, "check")) return line;
    // The checks are listed, so what is left to say is the review, unless it is the now.
    return now.stage === "check" && now.state !== "active" ? null : lineOf({ check: { ci: "none", review: check.review } }, "check");
  }
  if (stage.id === "land") return (change.landed_at && commitsOf(change).length) || line === landingLineOf(change) ? null : line;
  if (stage.id === "deploy") return change.reach?.targets.length && line === lineOf({ land: { state: "landed" }, reach: change.reach }, "deploy") ? null : line;
  return stage.id === "live" && liveRows(change).length ? null : line;
}

/** A landing's line as its open pull request words it: Land lists what that is made of (landingFacts). */
function landingLineOf(change: Pick<CodeChangeView, "pr">): string | null {
  const pr = landingPull(change);
  const land = pr && pullRequestFacts(pr).land;
  return land ? lineOf({ land }, "land") : null;
}

/** The pull request a change is to land by, while it is open. */
export const landingPull = (change: Pick<CodeChangeView, "pr">): CodeChangePull | null => {
  const pr = seen<CodeChangePull>(change.pr);
  return pr?.state === "open" ? pr : null;
};

/** One thing a landing needs, and whether it has it: a glyph's state, and its words (`branch` is the one it lands on). */
export type LandingFact = { key: "checks" | "review" | "branch"; state: "done" | "failed" | "active" | "waiting"; words: string };

/** What stands between an open pull request and its landing, each once: its checks, its review, its base branch. */
export function landingFacts(pr: CodeChangePull): LandingFact[] {
  const { check, land } = pullRequestFacts(pr);
  const ci: Partial<Record<string, LandingFact>> = {
    success: { key: "checks", state: "done", words: "Checks passed" }, failure: { key: "checks", state: "failed", words: "Checks failed" }, pending: { key: "checks", state: "active", words: "Checks running" },
  };
  const review: Partial<Record<string, LandingFact>> = {
    approved: { key: "review", state: "done", words: "Approved" }, changes: { key: "review", state: "failed", words: "Changes asked" }, required: { key: "review", state: "waiting", words: "Needs a review" },
  };
  const branch: LandingFact = land?.state === "conflict" ? { key: "branch", state: "failed", words: "Conflicts with {branch}" }
    : land?.state === "behind" ? { key: "branch", state: "waiting", words: "Behind {branch}" }
    : pr.mergeable_state === "clean" ? { key: "branch", state: "done", words: "No conflicts with {branch}" }
    : { key: "branch", state: "waiting", words: "Lands on {branch}" };
  return [branch, check && ci[check.ci], check && review[check.review]].filter((f): f is LandingFact => !!f);
}

/** When a change that has settled did, and how long it took to go live from its first edit; null while it is on its way. */
export function settledTime(change: CodeChangeView, now: LifecycleNow): { at: number; took: number | null } | null {
  if (now.stage === "live" && now.state === "done") {
    const deployed = (change.reach?.targets ?? []).flatMap((x) => (x.state === "live" && x.deploy ? [x.deploy.at] : []));
    const run = attemptsOf(change).speaks;
    const at = deployed.length ? Math.max(...deployed) : run?.status === "completed" ? run.updated_at : change.landed_at;
    return at ? { at, took: change.started_at && at > change.started_at ? at - change.started_at : null } : null;
  }
  const at = now.since === null || now.state === "done" ? codeChangeSettledAt(change) : null;
  return at && (now.state === "done" || now.state === "stopped" || !!change.reverted_at) ? { at, took: null } : null;
}

const UNREAD = new Set(Object.values(UNREAD_LINE));
/** A stage nobody can speak for: its cell says so itself, and there is nothing under it to open. */
export const unspoken = (stage: LifecycleStage): boolean => stage.state === "unknown" && !!stage.line && UNREAD.has(stage.line);

/** Why a stage has nothing to say, in the word or two its cell has room for. */
export const unspokenWord = (stage: LifecycleStage): string =>
  stage.line === UNREAD_LINE.loading ? "Reading" : stage.line === UNREAD_LINE.unreadable ? "Private" : "Not recorded";

/** Whether a stage has anything to open: a press that shows two words the bar already said is none. `steps`: the stages its speaking run's stations are drawn in. */
export function stageHolds(stage: LifecycleStage, change: CodeChangeView, now: LifecycleNow, steps: ReadonlySet<ChangeStageId>, card: ChangeStageId | null): boolean {
  const { id } = stage;
  if ((lineFor(stage, change, now) && !(unspoken(stage) && stage.id !== now.stage)) || notesByStage(change)[id].length || steps.has(id) || card === id) return true;
  const { older, unseen } = attemptsOf(change);
  switch (id) {
    case "work": return !!change.started_at;
    case "check": return !!listedChecks(change) || !!seen<CodeChangePull>(change.pr)?.reviews?.length || !!change.findings?.length || unseen.length > 0 || older.some((r) => stageOfAttempt(r) === "check");
    case "land": {
      const pr = seen<CodeChangePull>(change.pr);
      return (change.landed_at ? commitsOf(change).length > 0 : pr?.state === "open") || now.action === "main_run" || !!settledCard(change) || older.some((r) => stageOfAttempt(r) === "land");
    }
    case "deploy": return !!change.reach?.targets.length || now.action === "press_deploy";
    case "live": return liveRows(change).length > 0;
  }
}

// ── the code ─────────────────────────────────────────────────────────────────

export type ChangeCodeSource =
  /** Its pull request's files. */
  | { kind: "pull"; id: string }
  /** Everything between two points. */
  | { kind: "compare"; repository: string; base: string; head: string }
  /** The commits it landed as, each its own files. */
  | { kind: "commits"; repository: string; shas: string[] }
  /** It has code, and nothing this reader may read holds it: its commits as links, and why. */
  | { kind: "unknown"; why: UnreadCause }
  /** Still being read. */
  | { kind: "loading" }
  /** Nobody has written any yet. */
  | { kind: "none" };

/** Where the page reads a change's code from (CH12's table). */
export function codeSourceOf(change: CodeChangeView): ChangeCodeSource {
  if (change.pr_number) {
    if (change.pr === undefined) return { kind: "loading" };
    const pr = seen<CodeChangePull>(change.pr);
    if (pr) return { kind: "pull", id: pr._id };
    // A pull request the reader may not open keeps its code to itself.
    if (change.pr) return { kind: "unknown", why: "unreadable" };
  }
  const { repository } = change;
  if (change.landed_at) {
    if (repository && change.landed_base_sha && change.landed_sha) return { kind: "compare", repository, base: change.landed_base_sha, head: change.landed_sha };
    const shas = commitsOf(change).map((c) => c.sha);
    return repository && shas.length ? { kind: "commits", repository, shas } : { kind: "unknown", why: unseenWriters(change) ? "unreadable" : "none" };
  }
  const head = change.head_sha ?? change.branch;
  if (repository && change.base_sha && head) return { kind: "compare", repository, base: change.base_sha, head };
  return change.commits?.length || change.head_sha ? { kind: "unknown", why: "none" } : { kind: "none" };
}

export type CodeFile = { filename: string; status: string; additions: number; deletions: number; changes: number; patch?: string };
/** `unseen`: a session this reader may not see. It has no files and no count (CH12). */
export type CodeGroup = { key: string; writer: CodeChangeWriter | null; unseen?: true; files: CodeFile[] };

export const isPass = (change: Pick<CodeChangeRow, "checkout_key">): boolean => !!change.checkout_key;
export const unseenWriters = (change: Pick<CodeChangeView, "writers">): number => (change.writers ?? []).filter(isPrivateLink).length;

/**
 * A pass's files under the writer that wrote them; null for any other change, whose files are one list. A file that is
 * nobody's the reader may see is listed only when they may see every writer: else it is an unseen one's.
 */
export function groupFiles(change: Pick<CodeChangeView, "writers" | "checkout_key">, files: ReadonlyArray<CodeFile>): CodeGroup[] | null {
  if (!isPass(change) || !change.writers?.length) return null;
  const left = new Set(files);
  const groups: CodeGroup[] = change.writers.map((w, i) => {
    if (isPrivateLink(w)) return { key: `unseen-${i}`, writer: null, unseen: true, files: [] };
    const paths = new Set(w.paths);
    const own = files.filter((f) => paths.has(f.filename));
    for (const f of own) left.delete(f);
    return { key: w.conversation_id, writer: w, files: own };
  });
  if (left.size && !unseenWriters(change)) groups.push({ key: "rest", writer: null, files: files.filter((f) => left.has(f)) });
  return groups.filter((g) => g.unseen || g.files.length > 0);
}

/**
 * Its commits to link: its landing's, else its head. In a pass that holds a session this reader may not see, only the
 * ones a session they do see wrote: another's commit would say what the private one did.
 */
export function commitsOf(change: Pick<CodeChangeView, "commits" | "landed_shas" | "landed_sha" | "head_sha" | "writers" | "checkout_key">): CodeChangeCommit[] {
  const shas = change.landed_shas?.length ? change.landed_shas : [change.landed_sha ?? change.head_sha].filter((s): s is string => !!s);
  const all = change.commits?.length ? change.commits : shas.map((sha): CodeChangeCommit => ({ sha, subject: null, at: null }));
  if (!isPass(change) || !unseenWriters(change)) return all;
  const theirs = new Set((change.writers ?? []).flatMap((w) => (isPrivateLink(w) || !w.commit_subject ? [] : [w.commit_subject.trim()])));
  return all.filter((c) => !!c.subject && theirs.has(c.subject.trim()));
}

// ── the head ─────────────────────────────────────────────────────────────────

type LaterKind = "reverted" | "fixed";
/** What a later change did to this one. */
export const LATER_WORD: Record<LaterKind, string> = { reverted: "Reverted by", fixed: "Fixed by" };
export type LaterChange = CodeChangeDetail["later"][number] & { kind: LaterKind };

/** What later changed it, newest first: a revert, or a fix. */
export const laterOf = (change: Pick<CodeChangeView, "later">): LaterChange[] =>
  (change.later ?? []).filter((l): l is LaterChange => l.kind in LATER_WORD).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));

/** The session a reply reaches: the one shipping it, when the reader may see it. */
export const replyTo = (change: Pick<CodeChangeView, "writer">): CodeChangeSession | null => seen<CodeChangeSession>(change.writer);

/** The stage that starts open: the one that holds the now, and none once the change is live. */
export const openStage = (lifecycle: Lifecycle): ChangeStageId | null => (lifecycle.now.state === "done" && lifecycle.now.stage === "live" ? null : lifecycle.now.stage);

// ── a Drop ───────────────────────────────────────────────────────────────────

export type DropFacts = {
  /** Runs it stops, that this reader may see. */
  runs: CodeChangeRun[];
  /** A run it stops that this reader may not see. */
  unseenRun: boolean;
  /** An open card it takes back. */
  asks: boolean;
  /** A yes that stands for it, which it takes back. */
  approved: boolean;
  /** The pull request still open, unless this reader may not see it. */
  pull: { repository: string; number: number } | null;
  /** One is still open that this reader may not see, so it stays. */
  unseenPull: boolean;
};

/** Only before landing, and never twice. */
export const canDrop = (change: CodeChangeView): boolean => codeChangeOpen(change);

/** An answered card, as much of it as says what was chosen. */
export type AnsweredCard = { status?: string; options?: ReadonlyArray<{ label: string; route?: string }>; answer_index?: number } | null | undefined;

/** Whether the choice made on a card was the one that lets the change go on. Unknown is no. */
export const saidYes = (card: AnsweredCard): boolean => {
  const chosen = card?.status === "answered" && card.answer_index !== undefined ? card.options?.[card.answer_index] : undefined;
  return !!chosen && (optionVerdict(chosen) === "ship" || /^(yes|approve|land|merge)\b/i.test(chosen.label));
};

/** `answered`: the card its speaking run was answered on (settledCard), where the reader holds it. */
export function dropFacts(change: CodeChangeView, answered?: AnsweredCard): DropFacts {
  const { speaks, older, unseen } = attemptsOf(change);
  const all = speaks ? [speaks, ...older] : older;
  const pr = seen<CodeChangePull>(change.pr);
  const open = !!change.pr_number && (pr ? pr.state === "open" : !change.pr);
  return {
    runs: all.filter(runGoing),
    unseenRun: unseen.some((r) => r.live),
    asks: !!openCard(change),
    approved: speaks?.gate_decision_status === "answered" && saidYes(answered),
    pull: open && change.repository ? { repository: change.repository, number: change.pr_number! } : null,
    unseenPull: !!change.pr && !pr,
  };
}
