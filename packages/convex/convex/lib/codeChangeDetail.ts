// What a change's page reads (docs/architecture/changes.md CH12, CH14): the record, and each row linked to it judged by
// that row's own rule. A row the reader may not see is `{ private: true }`: that it exists, and nothing else.
import type { Doc, Id } from "../_generated/dataModel";
import type { CodeChangeCommit, CodeChangeDecision, CodeChangeDetail, CodeChangeFinding, CodeChangeLater, CodeChangeNote, CodeChangePull, CodeChangeReview, CodeChangeRun, CodeChangeSession, CodeChangeStanding, CodeChangeWriter, Judged, PrivateLink, PrivateRun } from "@codecast/shared/contracts/codeChange";
import { owedBy, stopWithoutWords } from "@codecast/shared/changeLifecycle";
import { CODE_CHANGE_RUNS_MAX } from "@codecast/shared/contracts/codeChange";
import { accessJudgeFor, canAccessCommit, canAccessConversation, canAccessPullRequest, workspaceGrantsAccess } from "./access";
import { landedShas } from "./changeGate";
import { commitTeamsOf } from "./commitOnMain";
import { commitRowsOfTeams, outsideRoom, rowsWithoutTeam, shaIs, type Room } from "./commitRows";
import { canReadChange, changeMayFollow, changeOpen, changeRow, type CodeChange } from "./codeChangeRead";
import { runLive } from "./runLive";
import { userMayRead } from "./decisionAccess";
import { reachOf, reachTargets } from "./deployReachRead";
import { prByNumber } from "./gitRefs";
import { publicPersonLabel } from "./personLabel";
import { withPrParts } from "./prParts";
import type { sessionLeftOut } from "./sessionStarts";

type Ctx = { db: any };
type Reader = Id<"users">;
const PRIVATE: PrivateLink = { private: true };

const ROWS_MAX = 100;
/** A commit's row can hold its patches, so only a landing's newest ones are opened, and the rest are shas alone. */
const COMMITS_READ = 8;
/** Traced fixes are read for this many of a landing's commits. */
const FIXES_READ = 20;

const pick = <T extends object, K extends keyof T>(row: T, keys: readonly K[]): Pick<T, K> =>
  Object.fromEntries(keys.filter((k) => row[k] !== undefined).map((k) => [k, row[k]])) as Pick<T, K>;

type LeftOut = NonNullable<ReturnType<typeof sessionLeftOut>>;

/** A session, as its link reads. Null when it is gone. One `leftOut` names (an agent is not told of it) reads as one the reader may not open. */
function sessionReader(ctx: Ctx, reader: Reader, leftOut?: LeftOut) {
  const seen = new Map<string, Promise<{ conv: Doc<"conversations">; link: Judged<CodeChangeSession> } | null>>();
  const load = async (id: Id<"conversations">) => {
    const conv: Doc<"conversations"> | null = await ctx.db.get(id);
    if (!conv) return null;
    const link: Judged<CodeChangeSession> = !leftOut?.(conv) && (await canAccessConversation(ctx, reader, conv as any))
      ? { conversation_id: String(conv._id), ...(conv.short_id ? { short_id: conv.short_id } : {}), title: conv.title ?? null }
      : PRIVATE;
    return { conv, link };
  };
  return (id: Id<"conversations"> | undefined) => {
    if (!id) return Promise.resolve(null);
    if (!seen.has(String(id))) seen.set(String(id), load(id));
    return seen.get(String(id))!;
  };
}
type SessionReader = ReturnType<typeof sessionReader>;

/** The sessions that wrote a change. One shipped by its branch or pull request lists none, so it is the session that shipped it, else the one that asked for it. */
async function writersOf(ctx: Ctx, change: CodeChange, session: SessionReader): Promise<Judged<CodeChangeWriter>[]> {
  const listed: Doc<"code_change_writers">[] = await ctx.db.query("code_change_writers").withIndex("by_change", (q: any) => q.eq("change_id", change._id)).take(ROWS_MAX);
  const from = change.writer_conversation_id ?? change.asked_by_conversation_id;
  const rows: Array<Pick<Doc<"code_change_writers">, "conversation_id" | "paths" | "path_count" | "commit_subject" | "created_at">> = listed.length || !from ? listed : [{ conversation_id: from, paths: [], path_count: 0, created_at: change.created_at }];
  const out = await Promise.all(rows.map(async (w): Promise<Judged<CodeChangeWriter> | null> => {
    const s = await session(w.conversation_id);
    if (!s) return null;
    if ("private" in s.link) return PRIVATE;
    // Whether it is at work this minute is the session list's to say: reading its heartbeat here would wake the page on every beat.
    const state = s.conv.status === "completed" || s.conv.inbox_killed_at ? "finished" : "idle";
    return { ...s.link, state, paths: w.paths, path_count: w.path_count, ...(w.commit_subject ? { commit_subject: w.commit_subject } : {}), created_at: w.created_at };
  }));
  return out.filter((w): w is Judged<CodeChangeWriter> => !!w);
}

const PR_FIELDS = [
  "repository", "number", "title", "state", "draft", "head_ref", "base_ref", "head_sha", "merge_commit_sha", "merged_at", "closed_at", "created_at", "updated_at",
  "files_synced_at", "checks_state", "review_decision", "mergeable_state", "auto_merge", "author_github_username", "additions", "deletions", "changed_files",
] as const;

const REVIEWS_SHOWN = 10;
const REVIEW_TEXT_MAX = 4000;

/** Each reviewer's newest verdict on a pull request, the ones that ask for changes first. A review withdrawn on GitHub, or not sent yet, is none. */
async function reviewsOf(ctx: Ctx, pull: Doc<"pull_requests">): Promise<CodeChangeReview[]> {
  const rows: Doc<"reviews">[] = await ctx.db.query("reviews").withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pull._id)).collect();
  const newest = new Map<string, CodeChangeReview>();
  for (const r of rows.sort((a, b) => a.submitted_at - b.submitted_at)) {
    const by = r.author_github_username;
    if (!by || (r.state !== "approved" && r.state !== "changes_requested")) continue;
    newest.set(by, { _id: String(r._id), by, state: r.state, at: r.submitted_at, ...(r.body?.trim() ? { text: r.body.slice(0, REVIEW_TEXT_MAX) } : {}), ...(r.html_url ? { url: r.html_url } : {}) });
  }
  return [...newest.values()].sort((a, b) => Number(b.state === "changes_requested") - Number(a.state === "changes_requested") || b.at - a.at).slice(0, REVIEWS_SHOWN);
}

async function pullOf(ctx: Ctx, reader: Reader, change: CodeChange): Promise<Judged<CodeChangePull> | null> {
  const row = change.repository && change.pr_number ? await prByNumber(ctx as any, change.repository, change.pr_number) : null;
  if (!row) return null;
  // One the change itself may not follow is not said to exist: its owner only named a number.
  if (!(await canAccessPullRequest(ctx, reader, row))) return (await changeMayFollow(ctx, change, row)) ? PRIVATE : null;
  const pr: any = await withPrParts(ctx, row, ["checks"]);
  const checks = pr.checks?.map((c: any) => pick(c, ["name", "status", "conclusion", "event"]));
  const reviews = await reviewsOf(ctx, row);
  return { _id: String(row._id), ...pick(pr, PR_FIELDS), ...(checks ? { checks } : {}), ...(reviews.length ? { reviews } : {}) } as CodeChangePull;
}

const RUN_FIELDS = [
  "workflow_name", "status", "created_at", "updated_at", "current_node_id", "fail_reason", "branch", "gate_prompt", "gate_node_id", "stop_station", "runner_device",
  "waiting_on_session", "lease_place", "merge", "landing", "machine_tries",
] as const;
const STATION_FIELDS = ["node_id", "status", "label", "outcome", "visits", "result_preview", "started_at", "completed_at", "session_id"] as const;

/** Whether a reader hears what the sessions of a run's stations said, in a station's result or in why the run stopped: they are as private as the session that started it (CH14). */
async function hearsStations(run: Doc<"workflow_runs">, reader: Reader, session: SessionReader, leftOut?: LeftOut): Promise<boolean> {
  if (leftOut?.((await session(run.spawner_conversation_id))?.conv ?? {})) return false;
  if (String(run.user_id) === String(reader) || !(run.fail_reason || run.node_statuses?.some((n) => n.session_id && n.result_preview))) return true;
  const from = await session(run.spawner_conversation_id);
  return !from || !("private" in from.link);
}

/** A run as its change reads it: its stations and where it stands, without its graph, its log or what it spent. `hears`: with what its stations' sessions said (hearsStations). */
export async function slimRun(ctx: Ctx, run: Doc<"workflow_runs">, hears = true): Promise<CodeChangeRun> {
  const card = run.gate_decision_id ? await ctx.db.get(run.gate_decision_id) : null;
  return {
    _id: String(run._id), user_id: String(run.user_id), ...(run.task_id ? { task_id: String(run.task_id) } : {}),
    ...pick((hears ? run : { ...run, fail_reason: stopWithoutWords(run.fail_reason) }) as any, RUN_FIELDS as readonly string[]),
    ...(card ? { gate_decision_id: String(card._id), gate_decision_status: card.status } : {}),
    ...(run.owed && run.owed_look_at ? { owed: { why: run.owed.why, by: owedBy(run)! } } : {}),
    ...(run.pr ? { pr: pick(run.pr, ["repository", "number", "first_head_sha", "head_sha"]) } : {}),
    ...(run.ci_verdict ? { ci_verdict: pick(run.ci_verdict, ["green", "head_sha", "at"]) } : {}),
    ...(run.review_verdict ? { review_verdict: pick(run.review_verdict as any, ["verdict", "head_sha", "at", "note_id"]) } : {}),
    node_statuses: (run.node_statuses ?? []).map((n: any) => pick(hears || !n.session_id ? n : { ...n, result_preview: undefined }, STATION_FIELDS)),
  } as CodeChangeRun;
}

/** What happens next to a change whose run stopped, while it is looked after (owedChanges.ts). */
async function owedOf(run: Doc<"workflow_runs">, session: SessionReader): Promise<Pick<CodeChangeRun, "owed">> {
  if (!run.owed || !run.owed_look_at) return {};
  const told = await session(run.owed.asked);
  return { owed: { why: run.owed.why, by: owedBy(run)!, ...(told ? { session: told.link } : {}) } };
}

/** A run as a reader who may not see it reads it: only whether it is still going. */
export const privateRun = (run: Pick<Doc<"workflow_runs">, "status" | "fail_reason">): PrivateRun => ({ private: true, live: runLive(run) });

export async function runsOf(ctx: Ctx, change: Pick<CodeChange, "_id">): Promise<Doc<"workflow_runs">[]> {
  return await ctx.db.query("workflow_runs").withIndex("by_change", (q: any) => q.eq("change_id", change._id)).order("desc").take(CODE_CHANGE_RUNS_MAX);
}

/** What was said on the change, read by whoever reads it. */
async function notesOf(ctx: Ctx, change: CodeChange, session: SessionReader, nameOf: (id: Id<"users">) => Promise<string | null>): Promise<CodeChangeNote[]> {
  const rows: Doc<"change_notes">[] = await ctx.db.query("change_notes").withIndex("by_change", (q: any) => q.eq("change_id", change._id)).order("desc").take(ROWS_MAX);
  return Promise.all(rows.map(async (n) => ({
    _id: String(n._id), kind: n.kind, text: n.text, created_at: n.created_at, ...(n.run_id ? { run_id: String(n.run_id) } : {}),
    author: await nameOf(n.user_id), session: (await session(n.conversation_id))?.link ?? null,
  })));
}

/** Findings filed on the change. One that also sits on a pull request or in a session is read by whoever reads that too. */
async function findingsOf(ctx: Ctx, reader: Reader, change: CodeChange, session: SessionReader): Promise<CodeChangeFinding[]> {
  const rows: Doc<"review_comments">[] = await ctx.db.query("review_comments").withIndex("by_change", (q: any) => q.eq("change_id", change._id)).take(ROWS_MAX);
  const out: CodeChangeFinding[] = [];
  for (const f of rows) {
    const pull: any = f.pull_request_id ? await ctx.db.get(f.pull_request_id) : null;
    if (f.pull_request_id && !(pull && (await canAccessPullRequest(ctx, reader, pull)))) continue;
    const link = f.conversation_id ? (await session(f.conversation_id))?.link : undefined;
    if (link && "private" in link) continue;
    out.push({ _id: String(f._id), ...pick(f as any, ["content", "file_path", "line_number", "severity", "disposition"]), resolved: !!f.resolved, created_at: f.created_at } as CodeChangeFinding);
  }
  return out;
}

async function openCardOf(ctx: Ctx, reader: Reader, change: CodeChange, session: SessionReader, leftOut?: LeftOut): Promise<Judged<CodeChangeDecision> | null> {
  const card: Doc<"session_decisions"> | null = await ctx.db.query("session_decisions").withIndex("by_change", (q: any) => q.eq("change_id", change._id).eq("status", "pending")).order("desc").first();
  if (!card) return null;
  if (leftOut?.((await session(card.conversation_id))?.conv ?? {}) || !(await userMayRead(ctx, reader, card))) return PRIVATE;
  return {
    _id: String(card._id), short_id: card.short_id ?? "", question: card.question, status: card.status, ...(card.category ? { category: card.category } : {}),
    options: card.options.map((o) => ({ label: o.label })), asked_user_ids: (card.asked_user_ids ?? [card.user_id]).map(String), created_at: card.created_at,
  };
}

type Landing = Map<string, Doc<"commits">[]>;
/**
 * The rows of a landing's newest commits, a session's and the webhook's, read once for the page: the change's own
 * workspace's, else those of another team its owner is on (a push of that team's lands it too, changeMayFollow).
 * `outside`: what may be read of rows no team has, for a commit with neither.
 */
export async function landingRows(ctx: Ctx, change: CodeChange, outside?: Room): Promise<Landing> {
  const here = await commitTeamsOf(ctx, change.workspace);
  const others = [...(await commitTeamsOf(ctx, `user:${change.user_id}`))].filter((id) => !here.has(id));
  const named = (c: Doc<"commits">) => !c.repository || c.repository === change.repository;
  const own = async (owner: Id<"users">) => String(owner) === String(change.user_id) || (await canReadChange(ctx, owner, change));
  return new Map(await Promise.all(landedShas(change).slice(-COMMITS_READ).map(async (sha) => {
    for (const teams of [[...here], others]) {
      const rows = (await commitRowsOfTeams(ctx, teams, shaIs(sha))).filter(named);
      if (rows.length) return [sha, rows] as const;
    }
    return [sha, outside ? (await rowsWithoutTeam(ctx, sha, outside, own)).filter(named) : []] as const;
  })));
}

/** The landing's commits, each subject only where a row of that commit is one the reader may see. */
async function commitsOf(ctx: Ctx, reader: Reader, change: CodeChange, landing: Landing): Promise<CodeChangeCommit[]> {
  return Promise.all(landedShas(change).map(async (sha) => {
    const rows = landing.get(sha) ?? [];
    let subject: string | null = null;
    for (const row of rows) if (await canAccessCommit(ctx, reader, row)) { subject = row.message.split("\n")[0]!.slice(0, 200); break; }
    return { sha, subject, at: rows.find((r) => r.main_at != null)?.main_at ?? null };
  }));
}

type ReachRead = Pick<CodeChangeDetail, "reach" | "reach_read" | "deploys">;

/** How far a landing has gone on the deploy targets `canRead` covers. */
export async function changeReach(ctx: Ctx, canRead: (workspace: string) => Promise<boolean>, change: CodeChange, landing: Landing): Promise<ReachRead> {
  if (!change.repository) return { reach: null, reach_read: "none", deploys: false };
  if (!(await reachTargets(ctx, canRead, change.repository)).length) {
    // Targets this reader cannot see are said to exist only where the change's owner can: to anyone else, someone else's
    // deploys of a repository they merely named read the same as none.
    const hidden = (await reachTargets(ctx, (workspace) => workspaceGrantsAccess(ctx, change.user_id, workspace), change.repository)).length > 0;
    return { reach: null, reach_read: hidden ? "unreadable" : "read", deploys: hidden };
  }
  if (!change.landed_at) return { reach: null, reach_read: "none", deploys: true };
  // Which targets it touches is known only when every commit's files are; otherwise it may touch any of them.
  const shas = landedShas(change);
  const lists = shas.map((sha) => landing.get(sha)?.find((c) => c.files)?.files);
  const files = shas.length && lists.every(Boolean) ? [...new Set(lists.flatMap((l) => l!.map((f) => f.filename)))] : null;
  const main_at = landing.get(shas[shas.length - 1] ?? "")?.find((c) => c.main_at != null)?.main_at ?? null;
  return { reach: await reachOf(ctx, canRead, change.repository, { sha: change.landed_sha ?? null, main_at, merged_at: change.landed_at }, files), reach_read: "read", deploys: true };
}

/** The open changes whose run a list reads, and the recent landings whose reach it does, newest first. A run row holds every station's output and a commit's its patches, so these counts are what bound the read. */
const STANDING_RUNS = 100, STANDING_LANDED = 30;
/** A landing older than this reads as on main whatever its own deploy did: every deploy since carried it. */
const STANDING_MS = 7 * 86_400_000;

/** Where the changes of a list stand, for one reader who can read them all. */
export async function changesStanding(ctx: Ctx, reader: Reader, changes: ReadonlyArray<CodeChange>, now = Date.now()): Promise<CodeChangeStanding[]> {
  const judge = await accessJudgeFor(ctx, reader);
  const canReadTargets = (workspace: string) => workspaceGrantsAccess(ctx, reader, workspace);
  const session = sessionReader(ctx, reader);
  const open = changes.filter(changeOpen).slice(0, STANDING_RUNS);
  const landed = changes.filter((c) => c.landed_at && now - c.landed_at < STANDING_MS).slice(0, STANDING_LANDED);
  // Who is on each, without its files.
  const on = async (c: CodeChange) => (await writersOf(ctx, c, session)).map((w) => ("private" in w ? w : { ...w, paths: [] }));
  return Promise.all([
    ...open.map(async (c): Promise<CodeChangeStanding> => {
      const run: Doc<"workflow_runs"> | null = c.current_run ? await ctx.db.get(c.current_run) : null;
      return { change_id: String(c._id), writers: await on(c), run: run && ((await judge("workflow_runs", run)) ? await slimRun(ctx, run, await hearsStations(run, reader, session)) : privateRun(run)) };
    }),
    ...landed.map(async (c): Promise<CodeChangeStanding> => ({ change_id: String(c._id), writers: await on(c), ...(await changeReach(ctx, canReadTargets, c, await landingRows(ctx, c))) })),
  ]);
}

/** What later changed it: the traced fixes to its lines, and the commit that took it out. */
async function laterOf(ctx: Ctx, reader: Reader, change: CodeChange): Promise<CodeChangeLater[]> {
  const out: CodeChangeLater[] = [];
  if (!change.repository) return out;
  // A commit is on main for every workspace: another workspace's change of it is not said to exist.
  const byCommit = async (sha: string) => {
    const rows: CodeChange[] = await ctx.db.query("code_changes").withIndex("by_repository_landed", (q: any) => q.eq("repository", change.repository).eq("landed_sha", sha)).take(10);
    for (const row of rows) if (String(row._id) !== String(change._id) && (await canReadChange(ctx, reader, row))) return { short_id: row.short_id, title: row.title };
    return null;
  };
  if (change.reverted_at) out.push({ kind: "reverted", ...(change.reverted_sha ? { sha: change.reverted_sha } : {}), at: change.reverted_at, change: change.reverted_sha ? await byCommit(change.reverted_sha) : null });
  const fixes = new Map<string, number>();
  for (const sha of landedShas(change).slice(-FIXES_READ)) {
    const row: Doc<"landed_changes"> | null = await ctx.db.query("landed_changes").withIndex("by_repository_sha", (q: any) => q.eq("repository", change.repository).eq("sha", sha)).first();
    if (row && (await workspaceGrantsAccess(ctx, reader, row.workspace))) for (const f of row.fixed_by) fixes.set(f.sha, f.at);
  }
  for (const [sha, at] of [...fixes].sort((a, b) => b[1] - a[1]).slice(0, 10)) out.push({ kind: "fixed", sha, at, change: await byCommit(sha) });
  return out;
}

/** The whole page of one change for one reader, who can read the change itself. `leftOut`: the sessions an agent is not told of (sessionLeftOut), with what their stations said and the card they opened. */
export async function changeDetail(ctx: Ctx, reader: Reader, change: CodeChange, leftOut?: LeftOut): Promise<CodeChangeDetail> {
  const judge = await accessJudgeFor(ctx, reader);
  const session = sessionReader(ctx, reader, leftOut);
  const names = new Map<string, Promise<string | null>>();
  const nameOf = (id: Id<"users">) => {
    if (!names.has(String(id))) names.set(String(id), ctx.db.get(id).then((u: any) => (u ? publicPersonLabel(u) : null)));
    return names.get(String(id))!;
  };
  const words = change.shared_words;
  const task: Doc<"tasks"> | null = change.task_id ? await ctx.db.get(change.task_id) : null;
  const canReadTargets = (workspace: string) => workspaceGrantsAccess(ctx, reader, workspace);
  const landing = await landingRows(ctx, change, outsideRoom());
  const [owner, writer, asked, writers, pr, runs, notes, findings, decision, reach, commits, later] = await Promise.all([
    nameOf(change.user_id), session(change.writer_conversation_id), session(change.asked_by_conversation_id), writersOf(ctx, change, session), pullOf(ctx, reader, change),
    runsOf(ctx, change), notesOf(ctx, change, session, nameOf), findingsOf(ctx, reader, change, session), openCardOf(ctx, reader, change, session, leftOut), changeReach(ctx, canReadTargets, change, landing), commitsOf(ctx, reader, change, landing), laterOf(ctx, reader, change),
  ]);
  return {
    ...changeRow(change),
    ...(change.share_token ? { share_token: change.share_token, ...(words ? { shared_words: { title: words.title, summary: words.summary } } : {}) } : {}),
    task: !task ? null : (await judge("tasks", task)) ? { _id: String(task._id), short_id: task.short_id, title: task.title, status: task.status } : PRIVATE,
    owner, writer: writer?.link ?? null, asked_by: asked?.link ?? null, writers, pr,
    runs: await Promise.all(runs.map(async (r) => ((await judge("workflow_runs", r)) ? { ...(await slimRun(ctx, r, await hearsStations(r, reader, session, leftOut))), ...(await owedOf(r, session)) } : privateRun(r)))),
    notes, findings, decision, ...reach, commits, later,
  };
}
