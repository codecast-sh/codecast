// A team's deploy targets as the Deploys page and a session's journey read
// them (deploys.md DP10 to DP12): the store's rows (hooks/useSyncDeployTargets),
// and what derives from them at read time. A target's live deploy, the one
// going out and its history are read from its deploys, never stored on it.
// Pure: no store, no React.
import type { CommitCiState, DeployLiveReader, DeployTargetPolicy, QueueGroup, TargetDevPush } from "@codecast/shared/contracts/deployTargets";
import { prNumberOf } from "@codecast/shared/changes";
import type { DeployPushSummary, DeployView } from "@codecast/shared/contracts/deploys";
import type { DeployPauseView } from "@codecast/shared/contracts/deployPause";
import type { SessionPriorityRef } from "@codecast/shared/contracts/priorities";
import type { TargetState } from "../ship/journey";

export type DeployTargetRow = {
  _id: string;
  workspace: string;
  team_id: string;
  name: string;
  /** What people see in place of `name` (targetName), one line on what goes live there, and whether it is plumbing the
   *  pages fold away (splitInternal). Absent from a server or cache that predates them. */
  label?: string | null;
  about?: string | null;
  internal?: boolean;
  repository: string;
  runs: "here" | "push";
  policy: DeployTargetPolicy;
  command: string | null;
  rollback: string | null;
  /** The workflow its deploys run as: codecast rolls such a target back itself, pausing production first (DP19). */
  workflow?: string | null;
  /** What that rollback adds to the workflow's inputs; without them codecast cannot send one. */
  rollback_inputs?: Record<string, string> | null;
  paths: string[];
  /** Paths under `paths` that ship nothing there (tests): commitTouchesTarget reads past them. */
  unless?: string[];
  can_deploy: boolean;
  can_redeploy_sha: boolean;
  /** The viewer can roll it back some way: codecast's rollback (a pause holder), or its own command on their machine. */
  can_rollback: boolean;
  /** The machine is the viewer's: its own rollback command goes there as a plain press, with no pause. */
  can_rollback_unpaused?: boolean;
  device_id: string | null;
  publisher_user_id: string;
  /** No checkout declared it: the page knows it only from its deploy records (no queue, no press). */
  record_only?: boolean;
  /** How its live version is read: a page naming the commit it runs, a GitHub status, or its deploys' own word. */
  live_reader?: DeployLiveReader | null;
  last_read?: { sha?: string; version?: string; at: number; error?: string } | null;
  /** The newest dev push (a dev watcher's push from a working tree) after the live deploy went live: prod runs
   *  someone's uncommitted work on top of that deploy. Never a deploy itself. */
  dev_push?: TargetDevPush | null;
  queue: {
    known: boolean;
    truncated: boolean;
    commits: number;
    untouched: number;
    head_sha: string | null;
    head_ci: CommitCiState;
    head_ci_url: string | null;
    shown: number;
    groups: QueueGroup[];
    /** The live sha the server counted the queue after (absent from an older server or cache). */
    after_sha?: string | null;
    /** Read time only (readQueue): the queue was counted after an older live deploy than the store's, so what waits
     *  is unknown until the target's next answer. Never stored. */
    reading?: true;
  };
};

/** A repository's production (DP17), one row per repository: every target of it reads its pause from here. */
export type DeployProductionRow = {
  /** The repository. */
  _id: string;
  workspace: string;
  team_id: string;
  repository: string;
  /** Its standing pause: nothing but the rollback that paused it is sent while it stands. */
  pause: DeployPauseView | null;
  /** The viewer may pause, lift and roll back production; lifting is further for whoever paused (can_lift). */
  can_pause: boolean;
  can_lift: boolean;
};

/** The production a target belongs to: its repository's row in the same workspace. */
export function productionOf(productions: ReadonlyArray<DeployProductionRow>, t: Pick<DeployTargetRow, "workspace" | "repository">): DeployProductionRow | undefined {
  return productions.find((p) => p.workspace === t.workspace && p.repository === t.repository);
}

export type DeployStatus = "requested" | "running" | "live" | "failed" | "cancelled";

export type TeamDeployRow = {
  _id: string;
  client_key?: string;
  workspace: string;
  target: string;
  repository: string;
  short_id: string;
  status: DeployStatus;
  trigger?: string;
  action: "deploy" | "redeploy" | "rollback";
  rollback_of: string | null;
  sha: string | null;
  previous_sha: string | null;
  version: string | null;
  url: string | null;
  source?: string;
  started_by: string | null;
  note: string | null;
  commits: number;
  /** The sessions whose commits it carried. */
  sessions: DeploySession[];
  steps?: Array<{ id: string; status: "pending" | "running" | "completed" | "failed" }>;
  /** Its commits by name (the newest few), each with the session that wrote it and the tasks it names. */
  commit_rows?: Array<{ sha: string; subject: string; author?: string; conversation_id?: string; tasks?: string[] }>;
  /** The tasks its commits named. */
  tasks?: Array<{ short_id?: string | null; title?: string | null }>;
  /** What happened after it went live, over its window (deploys.md DP7): counts only. */
  after?: { new_errors: number; regressions: number; reopened: number; quiet: boolean; open: boolean } | null;
  created_at: number;
  live_at: number | null;
  finished_at: number | null;
} & Partial<DeployPushSummary>;

/**
 * `user_id`: the session's owner. `priority`: the priority it serves, for a team with priorities on and a viewer who may
 * read it, else null. `task_short_ids`: the tasks this session's commits in the deploy name, every commit counted.
 */
export type DeploySession = { conversation_id: string; short_id?: string | null; title?: string | null; user_id?: string; priority?: SessionPriorityRef | null; task_short_ids?: string[] };

/**
 * One deploy as its two feeds send it into one store row (hooks/useSyncDeployTargets): the targets view (steps, what
 * came after) and the team's deploy records (commit rows with their lines, PR and branch; sessions with their owner
 * and tasks). Each would replace the row whole, so what one feed lacks is kept from the row the other left, and each
 * session keeps the fields the other feed gave it.
 */
export function mergeDeployRow<T extends Pick<TeamDeployRow, "sessions">>(prev: Partial<TeamDeployRow> | undefined, next: T): T {
  if (!prev) return next;
  const had = new Map((prev.sessions ?? []).map((s) => [s.conversation_id, s]));
  return { ...prev, ...next, sessions: (next.sessions ?? []).map((s) => ({ ...had.get(s.conversation_id), ...s })) } as T;
}

/** Who sent a deploy codecast did not start, by where it reports from. */
export function sourceWord(d: Pick<TeamDeployRow, "source" | "url">): string {
  const host = d.url ? (() => { try { return new URL(d.url!).hostname; } catch { return ""; } })() : "";
  if (/railway\./.test(host)) return "Railway";
  if (/expo\./.test(host)) return "EAS";
  const src = d.source ?? "";
  if (src.startsWith("github")) return "GitHub";
  if (src.includes("ship mark") || src === "marker") return "deploy.sh";
  if (src === "codecast") return "codecast";
  return src;
}

/** Who sent a deploy, as every surface names it: one that went out by itself (policy auto, trigger "schedule") says so
 *  beside the person it ran as, who never pressed it. */
export function startedByWords(d: Pick<TeamDeployRow, "source" | "url" | "trigger"> & { started_by?: string | { name: string } | null }): string {
  const who = typeof d.started_by === "string" ? d.started_by : d.started_by?.name ?? null;
  if (d.trigger === "schedule") return who ? `auto, as ${who}` : "auto";
  return who ?? sourceWord(d);
}

/** A deploy's sessions as the server sent them: an older row lists conversation ids alone. */
export const sessionsOf = (d: Pick<TeamDeployRow, "sessions">): DeploySession[] =>
  (d.sessions ?? []).map((x) => (typeof x === "string" ? { conversation_id: x } : x));

/**
 * A live deploy that took nothing new out: it carried no commits and sent the
 * sha already live. With no commits named but a new sha, its commits are only
 * unrecorded (or none touched the target), so it is not called a rebuild.
 */
export function rebuiltOnly(d: Pick<TeamDeployRow, "status" | "action" | "commits" | "sha" | "previous_sha" | "dirty">): boolean {
  // A push with uncommitted files shipped something new even on the same sha.
  if (d.dirty) return false;
  return d.status === "live" && d.action === "deploy" && !d.commits && (!d.previous_sha || d.previous_sha === d.sha);
}

/**
 * One deploy read alone (deploys.get) as the row the Deploys page lists, for a
 * deploy older than the page's window. Its sessions come without titles.
 */
export function teamRowOfView(v: DeployView & { after?: TeamDeployRow["after"] }, workspace: string): TeamDeployRow {
  const sessions = [...new Set(v.commits.flatMap((c) => (c.conversation_id ? [String(c.conversation_id)] : [])))];
  return {
    _id: v._id,
    workspace,
    target: v.target,
    repository: v.repository ?? "",
    short_id: v.short_id,
    status: v.status,
    trigger: v.trigger,
    action: v.action ?? "deploy",
    rollback_of: v.rollback_of ?? null,
    sha: v.sha,
    previous_sha: v.previous_sha,
    version: v.version,
    url: v.url,
    source: v.source,
    started_by: v.started_by?.name ?? null,
    note: v.note,
    commits: v.commits.length,
    sessions: sessions.map((conversation_id) => ({ conversation_id })),
    ...(v.steps ? { steps: v.steps.map(({ id, status }) => ({ id, status })) } : {}),
    commit_rows: v.commits.map((c) => ({ sha: c.sha, subject: c.subject, ...(c.author ? { author: c.author } : {}), ...(c.conversation_id ? { conversation_id: String(c.conversation_id) } : {}) })),
    // A carried change with no task is no task: the Changes view finds it by its commits (changeRows.ts).
    tasks: v.carries.flatMap((c) => (c.task_short_id ? [{ short_id: c.task_short_id, title: c.task_title }] : [])),
    // How the push got there, as a list row carries it: the names stay on the view.
    dirty: v.dirty ?? null,
    machine: v.machine ?? null,
    pushed_via: v.pushed_via ?? null,
    adds_count: v.adds?.length ?? 0,
    drops_count: v.drops?.length ?? 0,
    after: v.after ?? null,
    created_at: v.created_at,
    live_at: v.live_at,
    finished_at: v.finished_at,
  };
}

export const isOpen = (d: Pick<TeamDeployRow, "status">) => d.status === "requested" || d.status === "running";

/** An open deploy that is sending something: running, or asked for at a commit. One asked for with no commit yet (a
 *  press a machine has not picked up, or a stale request) is only asked for: it sends nothing anyone can name. */
export const isGoing = (d: Pick<TeamDeployRow, "status" | "sha">) => d.status === "running" || (d.status === "requested" && !!d.sha);

/** Why a target's open deploy holds its press, in the words every surface uses (Deploys page, PR page). */
export const openWords = (d: Pick<TeamDeployRow, "short_id" | "status" | "sha">) => `${d.short_id || "A deploy"} is ${isGoing(d) ? "going out" : "asked for"}`;

/** A target's deploys, newest first. */
export function deploysOf(t: Pick<DeployTargetRow, "name" | "repository">, deploys: ReadonlyArray<TeamDeployRow>): TeamDeployRow[] {
  return deploys.filter((d) => d.target === t.name && (!d.repository || !t.repository || d.repository === t.repository)).sort((a, b) => b.created_at - a.created_at);
}

/** Whether a newer deploy of the target went live after this one was asked for. */
export const supersededBy = (d: Pick<TeamDeployRow, "created_at">, live: Pick<TeamDeployRow, "created_at"> | null): boolean => !!live && live.created_at > d.created_at;

/**
 * The deploy open on a target now, from its deploys newest first: one actually going out before one only asked for (a
 * press with no commit yet must not hide the deploy running beside it), and never one asked for before the live deploy
 * (it never went out as asked; the server closes it as superseded).
 */
export function openOf<D extends Pick<TeamDeployRow, "status" | "sha" | "created_at">>(newestFirst: ReadonlyArray<D>, live: Pick<TeamDeployRow, "created_at"> | null): D | null {
  const open = newestFirst.filter((d) => isOpen(d) && !supersededBy(d, live));
  return open.find(isGoing) ?? open[0] ?? null;
}

/** What a target runs now, what is going out to it, and its history. */
export type TargetNow = { live: TeamDeployRow | null; open: TeamDeployRow | null; failed: TeamDeployRow | null; history: TeamDeployRow[] };
export function targetNow(t: Pick<DeployTargetRow, "name" | "repository">, deploys: ReadonlyArray<TeamDeployRow>): TargetNow {
  const mine = deploysOf(t, deploys);
  const live = mine.filter((d) => d.status === "live").sort((a, b) => (b.live_at ?? b.created_at) - (a.live_at ?? a.created_at))[0] ?? null;
  const open = openOf(mine, live);
  const failed = mine[0]?.status === "failed" ? mine[0] : null;
  return { live, open, failed, history: mine };
}

/** The earlier live deploy a Roll back returns to: the newest live one before the live deploy, on another sha. */
export function rollbackTarget(history: ReadonlyArray<TeamDeployRow>, live: TeamDeployRow | null): TeamDeployRow | null {
  return history.find((d) => d.status === "live" && d._id !== live?._id && !!d.sha && d.sha !== live?.sha) ?? null;
}

const sameSha = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.length >= 7 && b.length >= 7 && (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase()));

/**
 * A target's queue as of the live deploy the store holds, at read time. A target row and its deploys reach the store
 * by different feeds (a cached row from an earlier visit, the team's deploy records kept current elsewhere), so the
 * queue can be counted after an older live deploy than the one the page shows. Commits the live deploy carries never
 * read as waiting: when the queue lists the live commit, it and everything older go; when it was counted after an
 * earlier live deploy the store knows, what waits is unknown (`reading`) until the target's own answer arrives.
 * Returns the same row when nothing changes.
 */
export function readQueue(t: DeployTargetRow, deploys: ReadonlyArray<TeamDeployRow>): DeployTargetRow {
  if (t.record_only || !t.queue.known) return t;
  const live = targetNow(t, deploys).live;
  if (!live?.sha) return t;
  const shown = t.queue.groups.flatMap((g) => g.commits);
  const at = shown.find((c) => sameSha(c.sha, live.sha));
  if (at) {
    // main's order (main_at): the live commit and everything before it went out with it.
    const keep = (c: { main_at?: number; at: number }) => (c.main_at ?? c.at) > (at.main_at ?? at.at);
    const groups = t.queue.groups.map((g) => ({ ...g, commits: g.commits.filter(keep) })).filter((g) => g.commits.length);
    const left = groups.reduce((n, g) => n + g.commits.length, 0);
    // Every commit left is listed (the cut, and anything the read did not reach, was older), and the commits that
    // touch nothing here were counted from the older base, so neither count survives.
    return { ...t, queue: { ...t.queue, groups, commits: left, shown: left, truncated: false, untouched: 0, after_sha: live.sha } };
  }
  const base = t.queue.after_sha;
  if (base === undefined || sameSha(base, live.sha)) return t;
  // The deploy the queue was counted after: stale only when the store knows it went live before the live one.
  const counted = base ? deploysOf(t, deploys).find((d) => d.status === "live" && sameSha(d.sha, base)) : null;
  const liveAt = live.live_at ?? live.created_at;
  if (base && (!counted || (counted.live_at ?? counted.created_at) >= liveAt)) return t;
  return { ...t, queue: { ...t.queue, groups: [], commits: 0, shown: 0, untouched: 0, reading: true } };
}

/** The target's state in a glance: going out, failed, waiting with N commits, or up to date. */
export type TargetTone = "going" | "failed" | "waiting" | "current" | "unknown";
export function targetTone(t: DeployTargetRow, now: ReturnType<typeof targetNow>): TargetTone {
  if (now.open) return "going";
  if (now.failed) return "failed";
  // A target known only from its records has no queue: nobody knows whether it is up to date.
  if (t.record_only || !t.queue.known || t.queue.reading) return "unknown";
  return t.queue.commits > 0 ? "waiting" : "current";
}

/** Where one session's change is on each target: live in a deploy that carried it, going out, or waiting on main. */
export function sessionTargets(conversationId: string, targets: ReadonlyArray<DeployTargetRow>, deploys: ReadonlyArray<TeamDeployRow>): TargetState[] {
  const out: TargetState[] = [];
  for (const t of targets) {
    const waiting = t.queue.groups.some((g) => g.session?.conversation_id === conversationId);
    const carried = deploysOf(t, deploys).filter((d) => sessionsOf(d).some((x) => x.conversation_id === conversationId));
    const open = carried.find(isOpen);
    const live = carried.find((d) => d.status === "live");
    if (open) out.push({ name: t.name, state: "deploying", deploy: open.short_id, at: open.created_at });
    else if (waiting) out.push({ name: t.name, state: "waiting" });
    else if (live) out.push({ name: t.name, state: "live", deploy: live.short_id, at: live.live_at });
    else if (carried[0]?.status === "failed") out.push({ name: t.name, state: "failed", deploy: carried[0].short_id });
  }
  return out;
}


/** A target's name as people see it. Records, links and lookups keep `name`. */
export const targetName = (t: Pick<DeployTargetRow, "name" | "label">): string => t.label || t.name;

/** A target as a confirm names it: what people see, then the name the press is sent to where that differs. */
export const targetInFull = (t: Pick<DeployTargetRow, "name" | "label">): string => (t.label && t.label !== t.name ? `${t.label} (${t.name})` : t.name);

/** What a record calls a target (`repository#name`), as a confirm names it. */
export function targetNames(targets: ReadonlyArray<DeployTargetRow>): ReadonlyMap<string, string> {
  return new Map(targets.map((t) => [`${t.repository}#${t.name}`, targetInFull(t)]));
}

/** The targets people follow, and the team's own plumbing, which the pages fold into one. Each keeps its order. */
export function splitInternal<T extends Pick<DeployTargetRow, "internal">>(targets: ReadonlyArray<T>): { main: T[]; internal: T[] } {
  return { main: targets.filter((t) => !t.internal), internal: targets.filter((t) => t.internal) };
}

/** The one that speaks for a fold of targets while it is closed: a failed one before any going out, else the first in
 *  display order. */
export function foldLead(targets: ReadonlyArray<DeployTargetRow>, deploys: ReadonlyArray<TeamDeployRow>): DeployTargetRow | undefined {
  return targets.find((t) => targetTone(t, targetNow(t, deploys)) === "failed") ?? targets[0];
}

/** A target's display order: going out, failed, waiting (most commits first), then the rest by name. */
export function orderTargets(targets: ReadonlyArray<DeployTargetRow>, deploys: ReadonlyArray<TeamDeployRow>): DeployTargetRow[] {
  const rank: Record<TargetTone, number> = { going: 0, failed: 1, waiting: 2, current: 3, unknown: 4 };
  return [...targets].sort((a, b) => {
    const ta = targetTone(a, targetNow(a, deploys));
    const tb = targetTone(b, targetNow(b, deploys));
    return rank[ta] - rank[tb] || b.queue.commits - a.queue.commits || targetName(a).localeCompare(targetName(b));
  });
}

/** The targets a workspace's deploy records name that no checkout declared, as targets the page can show from their
 *  records: one per repository and target name (every personal project's target is `production`). `teamId` is "" in a
 *  personal workspace, where nothing presses. */
export function recordTargets(declared: ReadonlyArray<DeployTargetRow>, deploys: ReadonlyArray<TeamDeployRow>, teamId: string): DeployTargetRow[] {
  const keyOf = (repository: string | null | undefined, name: string) => `${repository || ""}#${name}`;
  const known = new Set(declared.map((t) => keyOf(t.repository, t.name)));
  // A record that names no repository is the declared target of its name, as deploysOf reads it.
  const names = new Set(declared.map((t) => t.name));
  const seen = new Map<string, TeamDeployRow>();
  for (const d of deploys) {
    const k = keyOf(d.repository, d.target);
    if (!known.has(k) && !(!d.repository && names.has(d.target)) && !seen.has(k)) seen.set(k, d);
  }
  return [...seen.values()].map((d) => recordTarget(d.workspace, teamId, d.target, d.repository || ""));
}

/** A target the page knows only from its records (or, for a personal project, from its Ship runs): no queue, no press. */
export function recordTarget(workspace: string, teamId: string, name: string, repository: string): DeployTargetRow {
  return {
    _id: `records#${repository}#${name}`, workspace, team_id: teamId, name, repository, runs: "push", policy: "press",
    command: null, rollback: null, paths: [], can_deploy: false, can_redeploy_sha: false, can_rollback: false, device_id: null, publisher_user_id: "",
    record_only: true,
    queue: { known: false, truncated: false, commits: 0, untouched: 0, head_sha: null, head_ci: "none", head_ci_url: null, shown: 0, groups: [] },
  };
}

/** A session's title as a person reads it: markup a prompt pasted into it (`<pasted_content id=…>`) left out. */
export function sessionWords(s: { title?: string | null; short_id?: string | null; conversation_id: string }): string {
  const t = (s.title ?? "").replace(/<\/?[a-z_][^>]*>/gi, " ").replace(/\s+/g, " ").trim();
  return t || s.short_id || s.conversation_id.slice(0, 7);
}

/** A squash-merged commit's pull request: GitHub's trailing "(#N)" taken off the subject, so the number can lead the row. */
export function prOfSubject(subject: string): { pr: number | null; subject: string } {
  const pr = prNumberOf(subject);
  return { pr, subject: pr ? subject.replace(/\s*\(#\d+\)\s*$/, "") : subject };
}
