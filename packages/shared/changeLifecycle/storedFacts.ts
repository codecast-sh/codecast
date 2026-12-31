// A stored change's facts (docs/architecture/changes.md CH5, CH6): its record,
// its runs, its pull request, its landing and how far its deploys got, as
// codeChanges.get returns them, turned into what changeLifecycle reads. The
// record says where the change landed and whether it was dropped; everything between is
// read from its run or its pull request. What the reader may not see, or nobody
// recorded, comes out as unknown and never as passed. Pure, with relative
// imports only.
import { isPrivateLink, type PrivateLink } from "../contracts/codeChange";
import type { DeployReach } from "../contracts/deployReach";
import { canAnswer, landedSha, LIVE_RUN_STATUSES } from "../contracts/shipRun";
import type { ChangeFacts, ChangeRunFacts, ChangeVehicle, ChangeWriter, UnreadCause } from "./lifecycle";
import { pullRequestFacts, type ChangePullRequest } from "./pullRequest";
import { changeRunFacts, fixedFindings, ranPastCheck, type ChangeRunReader, type ChangeRunRow } from "./runFacts";

type StoredWriter = { conversation_id?: string | null; title?: string | null; state?: ChangeWriter["state"]; path_count?: number } | PrivateLink;

/** The record (a code_changes row), as much of it as its lifecycle reads. */
export type StoredChange = {
  short_id: string;
  title?: string | null;
  source?: string | null;
  branch?: string | null;
  worktree?: string | null;
  /** `<device_id>:<checkout path>`, on a pass. */
  checkout_key?: string | null;
  pr_number?: number | null;
  started_at?: number | null;
  landed_at?: number | null;
  landed_sha?: string | null;
  closed_at?: number | null;
  reverted_at?: number | null;
  reverted_sha?: string | null;
};

/** A run the reader may not see. Not said to have ended, it counts as still going. */
type UnseenRun = PrivateLink & { live?: boolean };

/** The rows read beside the record, as `CodeChangeDetail` holds them. A part left out has not been read. */
export type StoredChangeParts = {
  /** Every run of the change, any order. */
  runs?: ReadonlyArray<ChangeRunRow | UnseenRun> | null;
  /** Its pull request; null when it has none. */
  pr?: (Omit<ChangePullRequest, "updated_at"> & { updated_at?: number }) | PrivateLink | null;
  writers?: ReadonlyArray<StoredWriter> | null;
  /** The newest card still open on it: its run's own, or the one the session its run waits on asked with. */
  decision?: { _id: string; asked_user_ids?: ReadonlyArray<string> } | PrivateLink | null;
  /** How far the landing has gone. Null says nothing by itself: `reach_read` says whether it was read. */
  reach?: DeployReach | null;
  reach_read?: ChangeFacts["reach_read"];
  /** The repository has deploy targets at all. */
  deploys?: boolean;
  /** What its checkouts hold, where the reader has them. */
  work?: ChangeFacts["work"];
};

/** The run that speaks for a change: the live one (a change has at most one), else the newest. */
export function speakingRun<R extends ChangeRunRow>(runs: ReadonlyArray<R>): R | null {
  const rank = (r: R) => Number(LIVE_RUN_STATUSES.has(r.status));
  return [...runs].sort((a, b) => rank(b) - rank(a) || (b.created_at ?? 0) - (a.created_at ?? 0))[0] ?? null;
}

/** What carries a stored change: a pass, a branch, a pull request, or the commit it landed as. */
export function storedVehicle(c: StoredChange, writers: ReadonlyArray<StoredWriter> = []): ChangeVehicle {
  if (c.checkout_key) {
    const files = writers.reduce((n, w) => n + (isPrivateLink(w) ? 0 : w.path_count ?? 0), 0);
    return { kind: "pass", folder: c.checkout_key.slice(c.checkout_key.indexOf(":") + 1), sessions: writers.length, files };
  }
  if (c.branch) return { kind: "branch", name: c.branch, worktree: c.worktree ?? null, pr: c.pr_number ?? null };
  if (c.pr_number) return { kind: "pr", number: c.pr_number, title: c.title ?? null };
  if (c.landed_sha) return { kind: "commit", sha: c.landed_sha };
  return { kind: "branch", name: c.short_id };
}

const REVIEW_SAID: Record<string, NonNullable<ChangeFacts["check"]>["review"]> = { ship: "approved", approve: "approved", changes: "changes" };

/** What a run's own CI and reviewer found, for a change with no pull request to say it: only once the run is past them. */
function runCheck(run: ChangeRunRow, at: ChangeRunFacts | null): ChangeFacts["check"] {
  if (at?.live && at.stage === "check" && at.state !== "fixing") return null;
  const ci = run.ci_verdict ? (run.ci_verdict.green ? "success" : "failure") : "none";
  const said = REVIEW_SAID[run.review_verdict?.verdict ?? ""] ?? "none";
  const review = said === "changes" && fixedFindings(run) ? "fixed" : said;
  return ci === "none" && review === "none" ? null : { ci, review };
}

/** Whose turn the change's open card makes it, for a reader who holds no more than the card. */
function askedOf(run: ChangeRunRow | null, card: StoredChangeParts["decision"], viewer: string | null | undefined): ChangeRunReader {
  if (!run || !card || isPrivateLink(card)) return {};
  if (run.gate_decision_id === card._id) return { decision: card };
  return run.waiting_on_session?.blocked ? { ask: { mine: canAnswer(card, viewer), open: true } } : {};
}

/**
 * A stored change as the facts its lifecycle reads: `storedChangeFacts(detail, detail, { id })` for what
 * codeChanges.get returns. `reader` says who is looking, and what they know of its run.
 */
export function storedChangeFacts(change: StoredChange, parts: StoredChangeParts = {}, reader: ChangeRunReader = {}): ChangeFacts {
  const writers = parts.writers ?? [];
  const pr = parts.pr && !isPrivateLink(parts.pr) ? parts.pr : null;
  const runs = parts.runs ?? [];
  const readable = runs.filter((r): r is ChangeRunRow => !isPrivateLink(r));
  const speaks = speakingRun(readable);
  // A run the reader may not see can be the newer one, so an ended run they can see does not say where the change is.
  const hidden = runs.length > readable.length;
  const run = speaks && (!hidden || LIVE_RUN_STATUSES.has(speaks.status)) ? speaks : null;

  const said = pr ? pullRequestFacts(pr) : null;
  const sha = change.landed_sha ?? null;
  const landed = !!change.landed_at || !!sha;
  const runSays = changeRunFacts(run, { ...askedOf(run, parts.decision, reader.id), ...reader });
  // What landed was checked by the run that landed it, whatever a later attempt did.
  const checker = (sha ? readable.find((r) => landedSha(r) === sha) : null) ?? run;
  const checkerSays = checker === run ? runSays : changeRunFacts(checker);
  const check = said?.check ?? (checker ? runCheck(checker, checkerSays) : null);

  // The record is the only word on a landing. A pull request or a run that says it merged and left none merged into
  // another branch, or its push has not been heard yet.
  const land: ChangeFacts["land"] = landed
    ? { state: "landed", sha, at: change.landed_at ?? null, how: change.checkout_key ? "pass" : change.pr_number ? "merged" : "pushed" }
    : said?.land?.state === "landed" || landedSha(run) ? { state: "unknown" } : said?.land ?? null;

  const closed: ChangeFacts["closed"] = change.closed_at ? { at: change.closed_at, reason: "dropped" } : said?.closed ? { at: said.closed.at } : null;

  // Reserved, or named by a person, and nothing has taken it out yet.
  const untouched = !landed && !closed && !change.started_at && parts.runs !== undefined && !runs.length && !change.pr_number;
  const why: UnreadCause = hidden || isPrivateLink(parts.pr) ? "unreadable"
    : parts.runs === undefined || (change.pr_number && parts.pr === undefined) ? "loading"
    : "none";
  // Having a run is not having passed Check. And one that ended saying nothing of where the change is leaves it unknown.
  const spoken = !!check || (!!checker && (!!land || !!runSays) && ranPastCheck(checker, checkerSays));
  // A live run the reader may not see is fixing, asking or landing right now (a change has at most one). One not said to have ended counts as live.
  const unseen = !run && !landed && !change.closed_at && runs.some((r) => isPrivateLink(r) && (r as UnseenRun).live !== false);

  const hands = writers.flatMap((w): ChangeWriter[] => (isPrivateLink(w) ? [] : [{ conversation_id: w.conversation_id ?? null, title: w.title ?? null, state: w.state ?? "finished" }]));
  // Before its first run and its pull request, the sessions on it are all that says where it is.
  const early = !landed && !closed && !change.pr_number && parts.runs !== undefined && !runs.length && hands.length > 0;

  return {
    vehicle: storedVehicle(change, writers),
    closed,
    run: untouched ? { state: "not_started", stage: "work", live: false } : runSays,
    ...(change.reverted_at ? { reverted: { at: change.reverted_at, sha: change.reverted_sha ?? null } } : {}),
    work: parts.work ?? (pr || early ? { uncommitted: 0, ahead: null, pushed: !!pr, writers: hands } : null),
    check,
    land,
    ...(said?.draft ? { draft: true } : {}),
    ...(said?.auto_merge ? { auto_merge: true } : {}),
    ...(!spoken || unseen ? { unread: { ...(spoken ? {} : { check: why }), ...(unseen ? { land: "unreadable" as const } : {}) } } : {}),
    reach: parts.reach ?? null,
    ...(parts.reach_read ? { reach_read: parts.reach_read } : {}),
    ...(parts.deploys !== undefined ? { deploys: parts.deploys } : {}),
  };
}
