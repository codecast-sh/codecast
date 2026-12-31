// A code change as an object, chg-N (docs/architecture/changes.md CH6, CH16): what the server's `codeChanges` queries
// return and what the web, the phone and the CLI read. The record holds identity, links and the two ends of a change's
// life; its stage and words are worked out from these rows by @codecast/shared/changeLifecycle, never sent. Types and
// constants only.
import type { DeployReach } from "./deployReach";

export const CHANGE_SHORT_ID_PREFIX = "chg";
/**
 * The first CLI that knows changes (CH15), released on 2026-12-30. A machine below it is never given a run that has one.
 */
export const CHANGE_MIN_CLI = "1.1.857";

/** The commits one codeChanges.landedAs asks about. */
export const LANDED_AS_MAX = 100;
/** The newest runs a change's detail holds. A run row holds its stations, so the count is what bounds the read. */
export const CODE_CHANGE_RUNS_MAX = 25;

/** What a change was made from, which decides what finds it again (CH7). */
export type ChangeSource = "session" | "branch" | "pr" | "checkout" | "named";
export type ChangeNoteKind = "review" | "blocker" | "progress" | "note";
/** Where a title or summary came from, strongest first (CH6). */
export const CHANGE_TEXT_SOURCES = ["person", "writer", "pull_request", "task", "files", "branch"] as const;
export type ChangeTextSource = (typeof CHANGE_TEXT_SOURCES)[number];

/** A linked row the reader may not see: it exists, and nothing else is said (CH14). */
export type PrivateLink = { private: true };
/** A run the reader may not see, and whether it is still going: nobody is told the change is their turn while one is. */
export type PrivateRun = PrivateLink & { live: boolean };
export type Judged<T> = T | PrivateLink;
export const isPrivateLink = (row: object | null | undefined): row is PrivateLink => !!row && (row as PrivateLink).private === true;

/** A list row: the record as stored, less what only the server or a detail page needs. */
export type CodeChangeRow = {
  _id: string;
  short_id: string;
  user_id: string;
  workspace: string;
  team_id?: string;
  title: string;
  title_source: ChangeTextSource;
  summary?: string;
  summary_source?: ChangeTextSource;
  source: ChangeSource;
  repository?: string;
  branch?: string;
  worktree?: string;
  /** `<device_id>:<checkout path>`, on a shared checkout's pass. */
  checkout_key?: string;
  task_id?: string;
  pr_number?: number;
  base_sha?: string;
  head_sha?: string;
  landed_at?: number;
  landed_sha?: string;
  landed_base_sha?: string;
  landed_shas?: string[];
  /** A person dropped it: nothing else closes a change. */
  closed_at?: number;
  closed_by?: string;
  closed_note?: string;
  reverted_at?: number;
  reverted_sha?: string;
  started_at?: number;
  /** Only on rows the owner's own link state is drawn from: the detail. */
  share_token?: string;
  /** Beside its link's token: the words that link shows, as they were when a person last confirmed them (CH14). */
  shared_words?: PublicChangeWords;
  created_at: number;
  updated_at: number;
};

export type CodeChangeTask = { _id: string; short_id: string; title: string; status: string };
export type CodeChangeSession = { conversation_id: string; short_id?: string; title: string | null };
/** `state`: whether its session is at work. `paths` is cut at 200 on write; `path_count` is the whole. */
export type CodeChangeWriter = CodeChangeSession & { state: "working" | "idle" | "finished"; paths: string[]; path_count: number; commit_subject?: string; created_at: number };
export type CodeChangePull = {
  _id: string; repository: string; number: number; title: string; state: "open" | "closed" | "merged"; draft?: boolean;
  head_ref?: string; base_ref?: string; head_sha?: string; merge_commit_sha?: string; merged_at?: number; closed_at?: number;
  created_at: number; updated_at: number; files_synced_at?: number; checks_state?: string;
  checks?: Array<{ name: string; status: string; conclusion?: string | null; event?: string }>;
  review_decision?: string; reviews?: CodeChangeReview[]; mergeable_state?: string; auto_merge?: unknown; author_github_username?: string;
  additions?: number; deletions?: number; changed_files?: number;
};
/** What a person's newest review of a pull request says: one per reviewer, a plain comment left out since it settles nothing. */
export type CodeChangeReview = { _id: string; by: string; state: "approved" | "changes_requested"; text?: string; url?: string; at: number };
/**
 * Who has a change whose run stopped: a session, codecast (it starts again by itself), or nobody until what it waits for
 * is over. `nobody`: no session could be reached, or a person was told that it is theirs.
 */
export type OwedBy = "session" | "itself" | "blocked" | "nobody";
/** A run as a change reads it: its row without the graph or its log (changeLifecycle's ChangeRunRow, and its own page's id). */
export type CodeChangeRun = {
  _id: string; workflow_name?: string; status: string; user_id: string; task_id?: string; created_at: number; updated_at: number;
  current_node_id?: string; fail_reason?: string; branch?: string; gate_prompt?: string; gate_node_id?: string; gate_decision_id?: string; gate_decision_status?: string;
  stop_station?: string; runner_device?: string;
  node_statuses: Array<{ node_id: string; status: string; label?: string; outcome?: string; visits?: number; result_preview?: string; started_at?: number; completed_at?: number; session_id?: string }>;
  waiting_on_session?: { node_id: string; conversation_id?: string; since?: number; blocked?: boolean };
  lease_place?: { holds: boolean; since: number; position?: number };
  merge?: { sha: string; at: number; pr_url?: string };
  landing?: { first_sha: string; sha: string; at: number };
  pr?: { repository: string; number: number; first_head_sha: string; head_sha: string };
  machine_tries?: { station: string; tries: number; at: number; gave_up?: boolean };
  ci_verdict?: { green: boolean; head_sha: string; at: number };
  review_verdict?: { verdict: string; head_sha: string; at: number; note_id?: string };
  /** It stopped with its change still to ship (convex owedChanges.ts): what happens next and who has it; the session that was told, in a change's detail alone. */
  owed?: { why: string; by?: OwedBy; session?: Judged<CodeChangeSession> };
};
export type CodeChangeNote = { _id: string; kind: ChangeNoteKind; text: string; created_at: number; run_id?: string; author: string | null; session: Judged<CodeChangeSession> | null };
export type CodeChangeFinding = { _id: string; content: string; file_path?: string; line_number?: number; severity?: string; disposition?: "fixed" | "deferred" | "rejected"; resolved: boolean; created_at: number };
export type CodeChangeDecision = { _id: string; short_id: string; question: string; status: string; category?: string; options: Array<{ label: string }>; asked_user_ids: string[]; created_at: number };
/** A commit of its landing. `subject` is null when no row of it is one the reader may see. */
export type CodeChangeCommit = { sha: string; subject: string | null; at: number | null };
/** What later changed it: the change that fixed or reverted it, else the commit alone. */
export type CodeChangeLater = { kind: "fixed" | "reverted"; sha?: string; at: number | null; change: Judged<{ short_id: string; title: string }> | null };

/** What `codeChanges.get` returns: the row, and each row linked to it as this reader may see it. */
export type CodeChangeDetail = CodeChangeRow & {
  task: Judged<CodeChangeTask> | null;
  /** The person who owns it, by name. */
  owner: string | null;
  writer: Judged<CodeChangeSession> | null;
  asked_by: Judged<CodeChangeSession> | null;
  writers: Judged<CodeChangeWriter>[];
  pr: Judged<CodeChangePull> | null;
  /** Newest first. */
  runs: Array<CodeChangeRun | PrivateRun>;
  notes: CodeChangeNote[];
  findings: CodeChangeFinding[];
  /** The newest card still open on it. */
  decision: Judged<CodeChangeDecision> | null;
  /** How far its landing has gone; `reach_read` says whether a null was read or could not be. */
  reach: DeployReach | null;
  reach_read: "read" | "unreadable" | "none";
  /** Its repository has deploy targets the reader can see. */
  deploys: boolean;
  commits: CodeChangeCommit[];
  later: CodeChangeLater[];
};

/**
 * Where a listed change stands, which its row does not say (`codeChanges.standing`): an open one's newest run, null when it
 * has none, or how far a recent landing got. One no run and no pull request has taken out yet says who is on it, without
 * the files. A part left out was not read.
 */
export type CodeChangeStanding = { change_id: string; run?: CodeChangeRun | PrivateRun | null } & Partial<Pick<CodeChangeDetail, "reach" | "reach_read" | "deploys" | "writers">>;

/** The title and summary a public link shows. */
export type PublicChangeWords = { title: string; summary: string | null };

/** What a public link shows (CH14): no session, machine, path, branch, repository or person. */
export type SharedCodeChange = {
  short_id: string;
  title: string;
  summary: string | null;
  created_at: number;
  started_at: number | null;
  landed_at: number | null;
  closed_at: number | null;
  reverted_at: number | null;
  /** When the last place it goes to had it live; left out until then, and where nobody recorded it. */
  live_at?: number;
  /** When the now began, for one that failed, was stopped or went back; left out where nobody recorded it. */
  stopped_at?: number;
  /** `note`: what a stage with no time of its own is, where its state does not say (changeLifecycle publicNote). */
  stages: Array<{ id: string; label: string; state: string; note?: string }>;
  now: { stage: string; state: string; word: string; tone: string; since: number | null };
};

/** What `/cli/code-changes/resolve` answers. */
export type ResolvedChange = {
  change_id: string;
  short_id: string;
  workspace: string;
  branch: string | null;
  worktree: string | null;
  task_id: string | null;
  /** It is on main already: naming it resumes its deploy, and takes no new code. */
  landed: boolean;
  /** This call made it. */
  made: boolean;
};

/** The change a list or a link names, `chg-N` typed any way a person types it; null when it is no change. */
export function changeRefOf(ref: string | null | undefined): string | null {
  const m = /^chg-(\d+)$/i.exec((ref ?? "").trim());
  return m ? `${CHANGE_SHORT_ID_PREFIX}-${Number(m[1])}` : null;
}

/** The title of a public link to a change nobody has named for the public. */
export const PUBLIC_CHANGE_TITLE = "A code change";
/** Words said of the change itself. Any other source is another row's (a task, a pull request), which may be private, or names files and branches. */
const PUBLIC_WORDS: ReadonlySet<ChangeTextSource> = new Set(["person", "writer"]);
/** The title a public link would show now (CH14), in its confirm and once confirmed on its page. */
const publicChangeTitle = (change: Pick<CodeChangeRow, "title" | "title_source">): string => (PUBLIC_WORDS.has(change.title_source) ? change.title : PUBLIC_CHANGE_TITLE);
/** The title and summary a public link would show now. What it does show is what a person last confirmed (`shared_words`). */
export const publicChangeWords = (change: Pick<CodeChangeRow, "title" | "title_source" | "summary" | "summary_source">): PublicChangeWords =>
  ({ title: publicChangeTitle(change), summary: (change.summary_source && PUBLIC_WORDS.has(change.summary_source) && change.summary) || null });

/**
 * A graph's text as a machine whose CLI knows no changes can run it: its runner fills none of the names below, and
 * its `cast` has no `flow note`.
 */
export const forOlderRunner = (text: string): string => text
  .replace(/cast flow note --on (\S+) /g, "cast task comment $1 ")
  .replaceAll("$run_ref", "$task_id")
  .replaceAll("$work_ref", "task $task_id")
  .replaceAll("$work_command", "cast task context $task_id")
  .replaceAll("$verdict_command", "cast task verdict $task_id approve|changes|reject --note -")
  .replaceAll("$verdict_verb", "cast task verdict")
  .replaceAll("cast flow note ", "cast task comment $task_id ");

/** A whole graph so rewritten, every string in it. It runs on a task there, so it says so: one that opts in to none and names one is refused. */
export function graphForOlderRunner<T>(graph: T): T {
  if (typeof graph === "string") return forOlderRunner(graph).replace(/(\btakes\s*=\s*"[^"]*)\bchange\b/, "$1task") as T;
  if (Array.isArray(graph)) return graph.map(graphForOlderRunner) as T;
  if (!graph || typeof graph !== "object") return graph;
  return Object.fromEntries(Object.entries(graph).map(([k, v]) => [k, graphForOlderRunner(v)])) as T;
}
