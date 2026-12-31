// A code change's record as the store holds it (docs/architecture/changes.md CH6, CH16) and as a surface reads it. One
// `codeChanges.get` answer is split in two: the fields every list row has go to `codeChanges`, their only home, and what
// only that query returns goes to `codeChangeDetails`. codeChangeView lays them back together, with the parts a person can
// change here (its task, the card open on it) read live from the store, so a press shows before the server answers.
// Pure, with relative imports only: the phone reads it too.
import { isPrivateLink, type CodeChangeDecision, type CodeChangeDetail, type CodeChangeRow, type CodeChangeStanding, type CodeChangeTask } from "@codecast/shared/contracts/codeChange";
import { changeLifecycle, speakingRun, storedChangeFacts, type ChangeFacts, type ChangePullRequest, type ChangeRunFacts, type ChangeRunReader, type ChangeRunRow, type Lifecycle, type StoredChangeParts } from "@codecast/shared/changeLifecycle";
import { cachedAt } from "../detailRows";

type JoinedField = Exclude<keyof CodeChangeDetail, keyof CodeChangeRow>;
/** Every field only `get` returns. A new one is a compile error until it is listed here, and so reaches the store. */
const JOINED: Record<JoinedField, true> = {
  task: true, owner: true, writer: true, asked_by: true, writers: true, pr: true, runs: true, notes: true, findings: true,
  decision: true, reach: true, reach_read: true, deploys: true, commits: true, later: true,
};
export const CODE_CHANGE_JOINED_FIELDS = Object.keys(JOINED) as JoinedField[];

/** A `codeChangeDetails` row, keyed by the change's id. Its share link and the words it shows are here because no list row carries one. */
export type CodeChangeDetailRow = Pick<CodeChangeDetail, "_id" | "short_id" | "share_token" | "shared_words" | JoinedField> & { _cachedAt?: number };
/** A change as a surface reads it: its record, and the joined parts once its own read has landed. */
export type CodeChangeView = CodeChangeRow & Partial<Pick<CodeChangeDetail, JoinedField>>;

/** One `get` answer as its two rows. */
export function splitCodeChange(answer: CodeChangeDetail, held: CodeChangeDetailRow | undefined, now: number): { row: CodeChangeRow; detail: CodeChangeDetailRow } {
  const row: Record<string, unknown> = {};
  const detail: Record<string, unknown> = { _id: answer._id, short_id: answer.short_id, _cachedAt: cachedAt(held, now) };
  for (const [field, value] of Object.entries(answer)) (field in JOINED || field === "share_token" || field === "shared_words" ? detail : row)[field] = value;
  return { row: row as CodeChangeRow, detail: detail as CodeChangeDetailRow };
}

/** What a change's view reads from other collections. */
export type LiveChangeParts = { task?: { _id: string; short_id?: string; title?: string; status?: string } | null; decision?: { status?: string } | null };

/** Its task by the record's own link, so a link or an unlink shows at once; the store's task row names it where one is held. */
function liveTask(row: CodeChangeRow, detail: CodeChangeDetailRow, task: LiveChangeParts["task"]): CodeChangeDetail["task"] {
  if (!row.task_id) return null;
  if (task?._id === row.task_id && task.short_id) return { _id: task._id, short_id: task.short_id, title: task.title ?? "", status: task.status ?? "" } satisfies CodeChangeTask;
  const said = detail.task;
  return said && (isPrivateLink(said) || said._id === row.task_id) ? said : null;
}

/** The record with its joined parts laid on; the record alone until they are read, and undefined while nothing is held. */
export function codeChangeView(row: CodeChangeRow | undefined, detail: CodeChangeDetailRow | undefined, live: LiveChangeParts = {}): CodeChangeView | undefined {
  if (!row) return undefined;
  if (!detail) return row;
  const { _cachedAt: _at, ...joined } = detail;
  const view: CodeChangeView = { ...joined, ...row, task: liveTask(row, detail, live.task) };
  // A card this viewer has answered waits on nobody, though the server has not said so yet.
  const card = view.decision;
  const answered = live.decision?.status;
  if (card && !isPrivateLink(card) && answered && answered !== "pending") {
    view.decision = null;
    view.runs = view.runs?.map((r) => (!isPrivateLink(r) && r.gate_decision_id === card._id ? { ...r, gate_decision_status: answered } : r));
  }
  return view;
}

/** A change with these of its sessions at work, which the session list knows and the change's own read never says. */
export function withWritersAtWork(change: CodeChangeView, ids: ReadonlySet<string>): CodeChangeView {
  if (!ids.size) return change;
  return { ...change, writers: change.writers?.map((w) => (!isPrivateLink(w) && ids.has(w.conversation_id) ? { ...w, state: "working" as const } : w)) };
}

/** What a page that holds the speaking run's graph says of it (lib/changes/runFacts runFactsOf). */
export type SpokenRun = { run_id: string; facts: ChangeRunFacts | null };

/** Rows of other collections that say something of a change its own read has not, or has not yet: a list draws from these. */
export type ChangeExtras = { runs?: ReadonlyArray<ChangeRunRow>; spoken?: SpokenRun | null; pr?: ChangePullRequest | null } & Pick<StoredChangeParts, "work" | "deploys">;

/** Its pull request, from whichever read is newer: the change's own, or the pull requests the store holds. */
function pullOf(change: CodeChangeView, held: ChangeExtras["pr"]): StoredChangeParts["pr"] {
  if (!change.pr_number) return null;
  const own = change.pr;
  if (!held) return own;
  return !own || isPrivateLink(own) || held.updated_at > own.updated_at ? held : own;
}

/** Nothing held says what took this change out, though something did: its runs are not read yet. */
export const codeChangeRunsUnread = (change: CodeChangeView, runs?: ChangeExtras["runs"]): boolean => !change.runs && !runs?.length && !!change.started_at;

type AnyRun = NonNullable<StoredChangeParts["runs"]>[number];
const runId = (r: AnyRun): string | undefined => (isPrivateLink(r) ? undefined : (r as { _id?: string })._id);

/** Its runs from both reads: the newer row of each, and every run only one of them has. */
function runsOf(change: CodeChangeView, held: ChangeExtras["runs"]): StoredChangeParts["runs"] {
  if (codeChangeRunsUnread(change, held)) return undefined;
  if (!change.runs || !held?.length) return change.runs ?? held ?? [];
  const other = new Map(held.map((r) => [runId(r), r]));
  const own = change.runs.map((r): AnyRun => {
    const also = other.get(runId(r));
    if (!also || isPrivateLink(r)) return r;
    other.delete(r._id);
    return (also.updated_at ?? 0) > r.updated_at ? also : r;
  });
  return [...own, ...other.values()];
}

/**
 * A change as a list may read it once nothing keeps its own read live: without the parts that move by themselves, which
 * an answer from an hour ago holds as they were then. The record, and what its own feeds send, say the rest.
 */
export function settledCodeChange(change: CodeChangeView): CodeChangeView {
  const { runs: _runs, decision: _decision, reach: _reach, reach_read: _read, ...rest } = change;
  return rest;
}

/**
 * A settled change with what the list's read says of where it stands: its newest run, or how far its landing got. `card`:
 * the decision that run waits on, as this window holds it; one already answered waits on nobody.
 */
export function standingChange(settled: CodeChangeView, said: CodeChangeStanding | undefined, card: { _id: string; status: string } | null = null): CodeChangeView {
  if (!said) return settled;
  const { change_id: _id, run, ...reach } = said;
  if (run === undefined) return { ...settled, ...reach };
  const open = card?.status === "pending" ? (card as unknown as CodeChangeDecision) : null;
  const answered = card && !open && run && !isPrivateLink(run) && run.gate_decision_id === card._id;
  return { ...settled, ...reach, runs: run ? [answered ? { ...run, gate_decision_status: card.status } : run] : [], decision: open };
}

/** A change as the facts its lifecycle reads. */
export function codeChangeFacts(change: CodeChangeView, reader: ChangeRunReader = {}, extras: ChangeExtras = {}): ChangeFacts {
  const parts: StoredChangeParts = {
    runs: runsOf(change, extras.runs),
    pr: pullOf(change, extras.pr),
    writers: change.writers,
    decision: change.decision,
    ...(change.reach_read ? { reach: change.reach, reach_read: change.reach_read } : change.landed_at ? { reach_read: "loading" as const } : {}),
    ...(change.deploys !== undefined || extras.deploys !== undefined ? { deploys: change.deploys ?? extras.deploys } : {}),
    ...(extras.work ? { work: extras.work } : {}),
  };
  const facts = storedChangeFacts(change, parts, reader);
  // A run nobody has read may be landing it right now: whatever its pull request shows, the landing is nobody's turn yet.
  if (!parts.runs && codeChangeOpen(change)) facts.unread = { ...facts.unread, land: facts.unread?.land ?? "loading" };
  const spoken = extras.spoken;
  if (!spoken?.facts || !facts.run) return facts;
  const speaks = speakingRun((parts.runs ?? []).filter((r): r is ChangeRunRow & { _id?: string } => !isPrivateLink(r)));
  return speaks?._id === spoken.run_id ? { ...facts, run: spoken.facts } : facts;
}

/** Not landed and not dropped. A pull request someone closed ends no change. */
export const codeChangeOpen = (c: Pick<CodeChangeRow, "landed_at" | "closed_at">): boolean => !c.landed_at && !c.closed_at;

/** When a change landed or was dropped; null while it is open. */
export const codeChangeEndedAt = (c: Pick<CodeChangeRow, "landed_at" | "closed_at">): number | null => c.landed_at ?? c.closed_at ?? null;

/** When the last thing that settled it happened: a revert, else its landing or its drop. */
export const codeChangeSettledAt = (c: Pick<CodeChangeRow, "landed_at" | "closed_at" | "reverted_at">): number | null => c.reverted_at ?? codeChangeEndedAt(c);

/** Taken for a start that has not happened yet: a list never holds one (convex lib/codeChangeRead changeReserved). */
export const codeChangeReserved = (c: Pick<CodeChangeRow, "started_at" | "source">): boolean => !c.started_at && c.source !== "named";

/**
 * Where a change is, or null while nothing held can say: a record alone says where one landed or that it was dropped, and
 * nothing of what is between, so a pill draws the plain name until its read lands.
 */
export function codeChangeLifecycle(change: CodeChangeView | undefined, reader: ChangeRunReader = {}, extras: ChangeExtras = {}): Lifecycle | null {
  if (!change || (codeChangeOpen(change) && codeChangeRunsUnread(change, extras.runs))) return null;
  return changeLifecycle(codeChangeFacts(change, reader, extras));
}
