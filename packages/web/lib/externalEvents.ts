// One shape for every event that happened OUTSIDE codecast and belongs inside
// a codecast timeline: a git push, a check result, a review, a GitHub issue
// move, a Linear issue move.
//
// The point of the shape is that a single row component can render all of
// them. A surface (transcript, team feed, task rail, plan timeline, project
// timeline) converts whatever it holds into an ExternalEvent and hands it to
// ExternalEventRow. Nothing else about the surface has to know what a check
// run is.
//
// `refs` names the codecast and code objects the event belongs to. The row
// turns each one into a pill that opens it. A source adds a ref by filling a
// field; it never has to touch the row component.
import type { LucideIcon } from "lucide-react";
import {
  AlertTriangle,
  CircleDot,
  FileDiff,
  GitBranch,
  GitCommit,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageSquare,
  MessageSquareCode,
  Pencil,
  Rocket,
  RotateCcw,
  ShieldCheck,
  Tag,
  UserCheck,
} from "lucide-react";
import { repoBlobHref } from "./repoView";
import type { ExternalEventRecord } from "./externalEventRecord";
import { opsHref } from "../components/ops/opsPaths";
import { SOURCE_PROVIDERS, type SourceProvider } from "@codecast/shared/contracts/ingest";
import { checkOutcome } from "@codecast/shared/contracts";

export type ExternalEventSource = "github" | "linear" | "kaneo" | "jira" | "codecast" | "git" | IngestSourceProvider;

// A product's own feeds (external-data.md X1): their transitions ride the same
// timeline, named by the provider of the source that saw them.
type IngestSourceProvider = SourceProvider;
const INGEST_SOURCES: ReadonlySet<string> = new Set<string>(SOURCE_PROVIDERS);

/** Accent names map to the app's solarized tokens (see accentVar). */
export type ExternalEventAccent =
  | "green"
  | "red"
  | "yellow"
  | "blue"
  | "violet"
  | "cyan"
  | "magenta"
  | "orange"
  | "muted";

export type ExternalEventRef = {
  session_id?: string;
  task_id?: string;
  task_short_id?: string;
  plan_id?: string;
  project_id?: string;
  pr?: { repository: string; number: number };
  commit?: { repository: string; sha: string };
  issue?: { provider: "github" | "linear" | "kaneo" | "jira"; key: string; url?: string };
  file?: { repository: string; path: string; ref?: string; line?: number };
};

export type ExternalEvent = {
  id: string;
  source: ExternalEventSource;
  kind: string;
  title: string;
  summary?: string;
  url?: string;
  actor?: { login?: string; name?: string; avatar_url?: string; user_id?: string };
  at: number;
  refs: ExternalEventRef;
  meta?: Record<string, string | number | boolean | undefined>;
};

export type ExternalEventStyle = {
  icon: LucideIcon;
  accent: ExternalEventAccent;
  /** Past-tense verb the row shows before the title ("pushed", "merged"). */
  verb: string;
};

const ACCENT_VARS: Record<ExternalEventAccent, string> = {
  green: "var(--sol-green)",
  red: "var(--sol-red)",
  yellow: "var(--sol-yellow)",
  blue: "var(--sol-blue)",
  violet: "var(--sol-violet)",
  cyan: "var(--sol-cyan)",
  magenta: "var(--sol-magenta)",
  orange: "var(--sol-orange)",
  muted: "var(--sol-text-muted)",
};

/** The css color for an accent. Use this instead of writing a hex anywhere. */
export function accentVar(accent: ExternalEventAccent | undefined): string {
  return ACCENT_VARS[accent ?? "muted"];
}

/** A soft fill of the same accent, for chips and rails. */
export function accentSoft(accent: ExternalEventAccent | undefined, percent = 14): string {
  return `color-mix(in srgb, ${accentVar(accent)} ${percent}%, transparent)`;
}

export const DEFAULT_EXTERNAL_EVENT_STYLE: ExternalEventStyle = {
  icon: CircleDot,
  accent: "muted",
  verb: "changed",
};

// Accent choices respect the colors the app already spends elsewhere: cyan is
// forks and plans, violet is tasks, magenta is workflow gates, amber is
// triggers. Git takes blue for the ordinary movement of code and keeps the
// loud colors for the two states a reader must act on, red and green.
export const EXTERNAL_EVENT_STYLE: Record<string, ExternalEventStyle> = {
  commit: { icon: GitCommit, accent: "blue", verb: "committed" },
  push: { icon: GitBranch, accent: "blue", verb: "pushed" },
  // Local git activity (the daemon's reflog tail): the same blue as a push,
  // since it is the same ordinary movement of code, seen earlier.
  amend: { icon: GitCommit, accent: "blue", verb: "amended" },
  checkout: { icon: GitBranch, accent: "muted", verb: "switched" },
  merge: { icon: GitMerge, accent: "blue", verb: "merged" },
  pull: { icon: GitBranch, accent: "blue", verb: "pulled" },
  rebase: { icon: GitBranch, accent: "blue", verb: "rebased" },
  reset: { icon: RotateCcw, accent: "orange", verb: "reset" },
  cherry_pick: { icon: GitCommit, accent: "blue", verb: "cherry-picked" },
  revert: { icon: RotateCcw, accent: "orange", verb: "reverted" },
  pr_opened: { icon: GitPullRequest, accent: "green", verb: "opened" },
  pr_synchronize: { icon: GitCommit, accent: "blue", verb: "updated" },
  pr_review: { icon: UserCheck, accent: "violet", verb: "reviewed" },
  pr_review_comment: { icon: MessageSquareCode, accent: "violet", verb: "commented on" },
  pr_check: { icon: ShieldCheck, accent: "yellow", verb: "checked" },
  pr_merged: { icon: GitMerge, accent: "violet", verb: "merged" },
  pr_closed: { icon: GitPullRequestClosed, accent: "muted", verb: "closed" },
  pr_reopened: { icon: RotateCcw, accent: "green", verb: "reopened" },
  pr_behind: { icon: GitBranch, accent: "orange", verb: "fell behind" },
  pr_conflict: { icon: AlertTriangle, accent: "red", verb: "conflicts on" },
  pr_ready: { icon: GitPullRequest, accent: "green", verb: "is ready" },
  pr_review_requested: { icon: UserCheck, accent: "yellow", verb: "requested review on" },
  pr_ready_for_review: { icon: GitPullRequest, accent: "blue", verb: "marked ready" },
  pr_draft: { icon: GitPullRequestDraft, accent: "muted", verb: "moved to draft" },
  pr_edited: { icon: Pencil, accent: "muted", verb: "edited" },
  code_comment: { icon: MessageSquare, accent: "magenta", verb: "commented on" },
  file: { icon: FileDiff, accent: "blue", verb: "changed" },
  // Ship signals (the Changes page): a version tag push, and a deploy marker
  // from `cast ship mark`. Green: the moment code reaches people.
  release: { icon: Tag, accent: "green", verb: "released" },
  deploy: { icon: Rocket, accent: "green", verb: "deployed" },
};

/** The kinds of git activity, taken before the issue and ops sources register theirs. */
const GIT_KINDS: ReadonlySet<string> = new Set(Object.keys(EXTERNAL_EVENT_STYLE));

/**
 * Add or replace styles for kinds this file does not know about. The issue
 * events (GitHub, Linear) register their own kinds this way, so adding a
 * source never means editing the git style table.
 */
export function registerExternalEventStyles(styles: Record<string, ExternalEventStyle>): void {
  Object.assign(EXTERNAL_EVENT_STYLE, styles);
}

export function externalEventStyle(kind: string): ExternalEventStyle {
  return EXTERNAL_EVENT_STYLE[kind] ?? DEFAULT_EXTERNAL_EVENT_STYLE;
}

/** A check conclusion or a review state colors the row on its own. */
export function outcomeAccent(value: string | undefined): ExternalEventAccent | undefined {
  switch (value) {
    case "success":
    case "approved":
      return "green";
    case "failure":
    case "timed_out":
    case "changes_requested":
      return "red";
    case "cancelled":
    case "skipped":
    case "neutral":
    case "stale":
      return "muted";
    case "action_required":
      return "orange";
    case "pending":
    case "queued":
    case "in_progress":
      return "yellow";
    case "commented":
      return "violet";
    default:
      return undefined;
  }
}

/** The accent the row paints, outcome first and kind second. */
export function eventAccent(event: ExternalEvent): ExternalEventAccent {
  const meta = event.meta ?? {};
  const outcome = outcomeAccent(
    typeof meta.conclusion === "string"
      ? meta.conclusion
      : typeof meta.review_state === "string"
        ? meta.review_state.toLowerCase()
        : typeof meta.status === "string"
          ? meta.status
          : undefined,
  );
  return outcome ?? externalEventStyle(event.kind).accent;
}

export function shortSha(sha: string | undefined): string {
  return (sha ?? "").slice(0, 7);
}

function splitRepository(repository: string | undefined): { owner: string; repo: string } | null {
  if (!repository) return null;
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) return null;
  return { owner, repo };
}

export function prPath(ref: { repository: string; number: number } | undefined): string | null {
  const parts = splitRepository(ref?.repository);
  if (!parts || !ref) return null;
  return `/pr/${parts.owner}/${parts.repo}/${ref.number}`;
}

export function commitPath(ref: { repository: string; sha: string } | undefined): string | null {
  const parts = splitRepository(ref?.repository);
  if (!parts || !ref?.sha) return null;
  return `/commit/${parts.owner}/${parts.repo}/${ref.sha}`;
}

export function filePath(ref: ExternalEventRef["file"]): string | null {
  const parts = splitRepository(ref?.repository);
  if (!parts || !ref?.path) return null;
  const line = ref.line ? `#L${ref.line}` : "";
  return repoBlobHref(`${parts.owner}/${parts.repo}`, ref.ref ?? "HEAD", ref.path) + line;
}

export type { ExternalEventRecord } from "./externalEventRecord";

export function externalEventRowToExternalEvent(row: ExternalEventRecord): ExternalEvent {
  const meta = row.meta ?? {};
  const repository = row.repository;
  const filePathValue = typeof meta.file_path === "string" ? meta.file_path : undefined;
  const refs: ExternalEventRef = {
    session_id: row.conversation_id,
    task_id: row.task_id ?? row.task_ids?.[0],
    task_short_id: row.task_short_id,
    plan_id: row.plan_ids?.[0],
    project_id: row.project_ids?.[0],
  };
  if (repository && row.pr_number !== undefined) refs.pr = { repository, number: row.pr_number };
  if (repository && row.sha) refs.commit = { repository, sha: row.sha };
  if (repository && filePathValue) {
    refs.file = {
      repository,
      path: filePathValue,
      ref: row.sha ?? row.branch,
      line: typeof meta.line_number === "number" ? meta.line_number : undefined,
    };
  }
  // An issue event names an issue instead of a repository. The row carries it
  // whole, so the pill can open the tracker without the surface knowing which
  // tracker it is.
  if (row.issue?.key) {
    refs.issue = {
      provider: row.issue.provider === "linear" ? "linear" : row.issue.provider === "kaneo" ? "kaneo" : row.issue.provider === "jira" ? "jira" : "github",
      key: row.issue.key,
      url: row.issue.url,
    };
  }
  return {
    id: row._id,
    source: row.source === "linear" ? "linear" : row.source === "kaneo" ? "kaneo" : row.source === "jira" ? "jira" : row.source === "codecast" ? "codecast" : row.source === "git" ? "git" : row.source && INGEST_SOURCES.has(row.source) ? (row.source as SourceProvider) : "github",
    kind: row.kind ?? "commit",
    title: row.title ?? "",
    summary: row.summary,
    // A transition with no vendor link opens its group on the Ops page.
    url: row.url ?? (row.data?.group_short_id ? opsHref.issue(row.data.group_short_id) : undefined),
    actor: row.actor_login || row.actor_avatar_url || row.actor_user_id
      ? { login: row.actor_login, avatar_url: row.actor_avatar_url, user_id: row.actor_user_id }
      : undefined,
    at: row.created_at ?? 0,
    refs,
    meta: { ...meta, repository, branch: row.branch, issue_title: row.issue?.title, source_name: row.data?.source_name, release: row.data?.release, group_short_id: row.data?.group_short_id },
  };
}

/** A commit from the commits lane, as the git event it would have been. */
export function commitToExternalEventRow(commit: { _id: string; sha: string; message: string; timestamp: number; author_name?: string; author_login?: string; author_avatar_url?: string; repository?: string; branch?: string }): ExternalEventRecord {
  return {
    _id: commit._id,
    source: "git",
    kind: "commit",
    title: commit.message.split("\n")[0],
    sha: commit.sha,
    repository: commit.repository,
    branch: commit.branch,
    actor_login: commit.author_login ?? commit.author_name,
    actor_avatar_url: commit.author_avatar_url,
    created_at: commit.timestamp,
  };
}

/** A pull request's card, as the event of opening it: the card sits where the pull request was opened. */
export function pullRequestToExternalEventRow(pr: { _id: string; number: number; title: string; repository: string; author_github_username?: string; head_ref?: string; created_at: number }): ExternalEventRecord {
  return {
    _id: pr._id,
    source: "github",
    kind: "pr_opened",
    title: pr.title,
    pr_number: pr.number,
    repository: pr.repository,
    branch: pr.head_ref,
    actor_login: pr.author_github_username,
    created_at: pr.created_at,
  };
}

// ─── Quiet kinds and grouping ────────────────────────────────────────────────
// A feed of raw events is a firehose: one push produces a check row per job,
// a rebase produces a checkout and a rebase, and the shepherd narrates every
// merge-state flip. Two rules keep the feed and the transcript readable; the
// PR page still shows every row, because there the detail is the point.

/**
 * Kinds that carry no news for a reader. "Fell behind" is a state the
 * shepherd acts on by itself and the PR chip already shows; the row that
 * announces it is noise on every other surface.
 */
export const QUIET_EXTERNAL_EVENT_KINDS: ReadonlySet<string> = new Set(["pr_behind"]);

export function isQuietExternalEvent(row: { kind?: string }): boolean {
  return QUIET_EXTERNAL_EVENT_KINDS.has(row.kind ?? "");
}

/** Events on one thread of work: a pull request, else a branch, else a repo. */
export type ExternalEventGroup = {
  /** Stable across renders while the members are the same. */
  key: string;
  /** Newest first. */
  events: ExternalEventRecord[];
  /** The newest member's time; the group sits in the feed at this point. */
  at: number;
  /** One phrase per kind, most significant first. */
  phrases: ExternalEventPhrase[];
};

export type ExternalEventPhrase = {
  kind: string;
  text: string;
  count: number;
  /** Set when the phrase carries an outcome that deserves its own color. */
  accent?: ExternalEventAccent;
  /** What the commits are called, when they all share one title. */
  title?: string;
};

export function externalEventThreadKey(row: ExternalEventRecord): string {
  const repo = row.repository ?? "";
  if (row.pr_number !== undefined) return `${repo}#${row.pr_number}`;
  return `${repo}@${row.branch ?? ""}`;
}

/** The phrase an event counts toward: its kind, split where the outcome is the news. */
function phraseKind(row: ExternalEventRecord): string {
  if (row.kind === "pr_check") {
    const conclusion = String(row.meta?.conclusion ?? "").toLowerCase();
    // The backend records a stale check as a failed one (checksGreen.ts), which a list of checks shows as skipped.
    const outcome = conclusion === "stale" ? "failed" : checkOutcome({ status: String(row.meta?.status ?? ""), conclusion });
    return outcome === "failed" ? "pr_check_failed" : outcome === "passed" ? "pr_check_passed" : "pr_check";
  }
  if (row.kind === "pr_review" && String(row.meta?.review_state ?? "").toLowerCase() === "changes_requested") return "pr_changes_requested";
  return row.kind ?? "commit";
}

const PHRASE_EVENT_KIND: Record<string, string> = { pr_check_failed: "pr_check", pr_check_passed: "pr_check", pr_changes_requested: "pr_review" };

/** The style of the events a phrase counts. */
export function externalEventPhraseStyle(phrase: ExternalEventPhrase): ExternalEventStyle {
  return externalEventStyle(PHRASE_EVENT_KIND[phrase.kind] ?? phrase.kind);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The order phrases read in: the outcome a reader acts on first, then the
// movement of code, then the housekeeping around it.
const PHRASE_ORDER = [
  "pr_check_failed", "pr_conflict", "pr_changes_requested", "pr_review", "pr_review_comment", "pr_opened", "pr_merged", "pr_closed",
  "pr_ready", "pr_check_passed", "pr_check", "commit", "push", "pr_synchronize", "amend", "rebase", "merge", "pull",
  "cherry_pick", "revert", "reset", "checkout",
];

/** The phrases a group reads as, one per kind, e.g. "3 checks failed". */
export function summarizeExternalEvents(events: ExternalEventRecord[]): ExternalEventPhrase[] {
  const byKind = new Map<string, ExternalEventRecord[]>();
  for (const e of events) {
    const kind = phraseKind(e);
    const list = byKind.get(kind);
    if (list) list.push(e);
    else byKind.set(kind, [e]);
  }
  const rank = (kind: string) => {
    const i = PHRASE_ORDER.indexOf(kind);
    return i === -1 ? PHRASE_ORDER.length : i;
  };
  return [...byKind.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]))
    .map(([kind, rows]): ExternalEventPhrase => {
      const n = rows.length;
      switch (kind) {
        case "pr_check_failed":
          return { kind, count: n, text: `${plural(n, "check")} failed`, accent: "red" };
        case "pr_check_passed":
          return { kind, count: n, text: "checks passed", accent: "green" };
        case "pr_check":
          return { kind, count: n, text: plural(n, "check") };
        case "pr_changes_requested":
          return { kind, count: n, text: "changes requested", accent: "red" };
        case "pr_conflict":
          return { kind, count: n, text: "conflicts", accent: "red" };
        case "pr_ready":
          return { kind, count: n, text: "merges cleanly", accent: "green" };
        case "commit": {
          // One commit can arrive as several events; its sha says it is one.
          const count = new Set(rows.map((r) => r.sha || r._id)).size;
          // A change rebased or landed again keeps its title under each sha.
          const title = rows.every((r) => r.title === rows[0].title) ? rows[0].title : undefined;
          return { kind, count, text: plural(count, "commit"), ...(title ? { title } : {}) };
        }
        case "push": {
          const moved = rows.reduce((sum, r) => sum + (Number(r.meta?.commits_count) || 0), 0);
          return { kind, count: n, text: moved > 0 ? `pushed ${plural(moved, "commit")}` : n === 1 ? "pushed" : `pushed ×${n}` };
        }
        case "pr_synchronize":
          return { kind, count: n, text: "PR updated" };
        case "pr_opened": case "pr_merged": case "pr_closed": {
          // The event and the card of one pull request say one thing.
          const count = new Set(rows.map((r) => (r.pr_number === undefined ? r._id : `${r.repository}#${r.pr_number}`))).size;
          const verb = externalEventStyle(kind).verb;
          return { kind, count, text: count === 1 ? verb : `${verb} ×${count}` };
        }
        case "pr_review_comment":
          return { kind, count: n, text: plural(n, "review comment"), accent: "violet" };
        case "checkout": {
          // The last switch is where the checkout ended up.
          const to = rows.map((r) => r.meta?.to_ref).find((v) => typeof v === "string" && v);
          return { kind, count: n, text: to ? `switched to ${to}` : "switched" };
        }
        default: {
          const verb = externalEventStyle(kind).verb;
          return { kind, count: n, text: n === 1 ? verb : `${verb} ×${n}` };
        }
      }
    });
}

/**
 * Fold events that belong to one thread of work into groups. The input is any
 * order; each group's members and the groups themselves come back newest
 * first. Quiet kinds are dropped before grouping, and an announcement repeated
 * word for word on the same thread (a PR that flips between behind and
 * conflicting re-announces the conflict; a re-run check fails again) is kept
 * once, at its newest time.
 */
export function groupExternalEvents(rows: ExternalEventRecord[]): ExternalEventGroup[] {
  const byKey = new Map<string, ExternalEventRecord[]>();
  for (const row of rows) {
    if (isQuietExternalEvent(row)) continue;
    const key = externalEventThreadKey(row);
    const list = byKey.get(key);
    if (list) list.push(row);
    else byKey.set(key, [row]);
  }
  const groups: ExternalEventGroup[] = [];
  for (const [thread, all] of byKey) {
    all.sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
    const said = new Set<string>();
    const events = all.filter((e) => {
      const line = `${e.kind}|${e.title}|${e.meta?.conclusion ?? ""}`;
      if (said.has(line)) return false;
      said.add(line);
      return true;
    });
    groups.push({
      key: `${thread}:${events[0]._id}:${events.length}`,
      events,
      at: events[0].created_at ?? 0,
      phrases: summarizeExternalEvents(events),
    });
  }
  return groups.sort((a, b) => b.at - a.at);
}

/**
 * The runs of git activity in a transcript, each drawn as one row in the place
 * of its first event: commits, pushes, checks, reviews and pull requests
 * alike. `rows` is the timeline in order: a row that draws
 * nothing sits inside a run without ending it, and any other row ends it. A row
 * is asked only while a run is open, so a transcript without git costs nothing.
 * `runs` is keyed by the first event's id; `folded` holds the rest.
 */
export function foldExternalEventRuns(rows: { event?: ExternalEventRecord; drawsNothing?: () => boolean }[]): {
  runs: Map<string, ExternalEventGroup>;
  folded: Set<string>;
} {
  const runs = new Map<string, ExternalEventGroup>();
  const folded = new Set<string>();
  let run: ExternalEventRecord[] = [];
  const close = () => {
    if (run.length > 1) {
      const events = [...run].reverse();
      runs.set(run[0]._id, { key: `run:${run[0]._id}`, events, at: events[0].created_at ?? 0, phrases: summarizeExternalEvents(events) });
      for (const e of run.slice(1)) folded.add(e._id);
    }
    run = [];
  };
  for (const { event, drawsNothing } of rows) {
    if (event && GIT_KINDS.has(event.kind ?? "")) run.push(event);
    else if (run.length && !drawsNothing?.()) close();
  }
  close();
  return { runs, folded };
}

/** Who did an event, or undefined when the row names nobody. */
export function externalEventActorKey(row: ExternalEventRecord): string | undefined {
  return row.actor_user_id || row.actor_login || undefined;
}

/** The one person behind every event in a group, or undefined when it is several or none. */
export function externalEventGroupActor(group: ExternalEventGroup): string | undefined {
  const first = externalEventActorKey(group.events[0]);
  return first && group.events.every((e) => externalEventActorKey(e) === first) ? first : undefined;
}

/**
 * Fold a run of thread groups into one: a person hopping between worktrees
 * makes a group per branch, and the feed reads that run as one burst of work.
 * The input is newest first, as groupExternalEvents returns it.
 */
export function mergeExternalEventGroups(groups: ExternalEventGroup[]): ExternalEventGroup {
  if (groups.length === 1) return groups[0];
  const events = groups.flatMap((g) => g.events).sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
  return {
    key: `run:${groups.map((g) => g.key).join("+")}`,
    events,
    at: events[0].created_at ?? 0,
    phrases: summarizeExternalEvents(events),
  };
}

/** The shepherd states a pull request moves through, and how they read: a
 *  terse chip label, and the sentence a page with room says instead. */
export const SHEPHERD_STATE_STYLE: Record<string, { label: string; phrase: string; accent: ExternalEventAccent }> = {
  review_pending: { label: "review", phrase: "waiting for a review", accent: "yellow" },
  changes_requested: { label: "changes", phrase: "has changes to make", accent: "orange" },
  ci_pending: { label: "ci", phrase: "waiting on checks", accent: "yellow" },
  ci_red: { label: "ci red", phrase: "fixing failed checks", accent: "red" },
  behind: { label: "behind", phrase: "branch is behind its base", accent: "orange" },
  conflicts: { label: "conflicts", phrase: "has merge conflicts to resolve", accent: "red" },
  approved: { label: "approved", phrase: "approved", accent: "green" },
  ready: { label: "ready", phrase: "ready to merge", accent: "green" },
  merged: { label: "merged", phrase: "merged", accent: "violet" },
  closed: { label: "closed", phrase: "closed", accent: "muted" },
};

export function shepherdStyle(state: string | undefined): { label: string; phrase: string; accent: ExternalEventAccent } {
  const label = state ?? "open";
  return SHEPHERD_STATE_STYLE[state ?? ""] ?? { label, phrase: label.replace(/_/g, " "), accent: "muted" };
}
