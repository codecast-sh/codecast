// Writing a code change's record (docs/architecture/changes.md CH6 to CH8, CH14): finding the one a caller means or
// making it, giving it its branch once, its task, its words and its writers, and a person's Drop. Its pull request is
// lib/codeChangePull's to write and its landing lib/codeChangeLanded's.
//
// Two callers at once: every rule reads its index inside the mutation, so Convex retries the second and it finds the
// first one's row.
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ChangeSource, ResolvedChange } from "@codecast/shared/contracts/codeChange";
import { repositoryKeyOfRemote } from "@codecast/shared/contracts";
import { nextShortId } from "../counters";
import { isConversationOwner, resolveCreationPrivacy } from "../privacy";
import { canAccessPullRequest, isTeamMember, resolveSessionConversation } from "./access";
import { computeWorkspaceKey, makePermanent, parseWorkspaceKey, resolveWorkspaceKey, workspaceGrantsAccess } from "./accessKeys";
import { branchKey, defaultBranchesOf, onBranch, pullBranch } from "./changeBranch";
import { goingOntoMain, holderOf, waitingOn } from "./changeGate";
import { recordedRepoForFolder } from "./checkoutRepository";
import { canReadChange, changeByRef, changeOpen, changeRefusal, changeReserved, changesOfTask, isDropped, liveRunOfChange, type CodeChange } from "./codeChangeRead";
import { filesTitle, firstParagraph, firstWords, strongerWords } from "./codeChangeText";
import { normalizeRepository, prByNumber } from "./gitRefs";
import { resolveTeamForRepository } from "./repoTeam";
import { shipsChange } from "./runGraph";
import { liveRunsBy } from "./runLive";
import { getSystemConfig } from "./systemConfigRead";
import { requireTaskByRef, taskByRef } from "./taskGraph";

type Ctx = { db: any; scheduler?: any; runMutation?: any };
type Conversation = Doc<"conversations">;
type Task = Doc<"tasks">;
type Pull = Doc<"pull_requests">;
export type ChangeWriterInput = { session: string; paths: string[]; commit_subject?: string };

const WRITER_PATHS = 200;
const WRITERS_MAX = 100;
/** How many of a session's or a checkout's newest changes are read to find the open one. */
const LOOK_BACK = 50;
/** Whether a new change of this repository gets a record: `change_minting` is "on" for every one, or names the ones it is on for (changes.md CH15). */
export const mints = async (ctx: Ctx, repository: string | null | undefined): Promise<boolean> => {
  const value = await getSystemConfig(ctx, "change_minting");
  return value === "on" || (!!value && !!repository && value.split(",").includes(normalizeRepository(repository)));
};
const same = (a: unknown, b: unknown) => String(a ?? "") === String(b ?? "");

/** Have a task look again at whether its changes finished it (lib/taskChanges). Its own transaction: the task's writers load modules that every list of changes would then load too. */
const settleLater = async (ctx: Ctx, at: { change_id?: Id<"code_changes">; task_id?: Id<"tasks"> }): Promise<void> => ctx.scheduler?.runAfter(0, internal.codeChangesSweep.settle, at);

// ── A change's branch ────────────────────────────────────────────────────────

const DROPPED_BRANCH = (branch: string, who: string) => `${branch} was ${who}'s, which was dropped, so nothing ships from it again. Start from a new branch: git switch -c <new-name>`;

/** Why a branch cannot be `change`'s: another change has it, whatever workspace that one is in. Its number is for those who may read it. */
async function branchRefusal(ctx: Ctx, repository: string, branch: string, change: Pick<CodeChange, "_id" | "workspace"> | null, reads: (held: CodeChange) => Promise<boolean>): Promise<string | null> {
  const held = await holderOf(ctx, repository, branch);
  if (!held || held.landed_at || same(held._id, change?._id)) return null;
  const who = (await reads(held)) ? held.short_id : "another change";
  return held.closed_at ? DROPPED_BRANCH(branch, who) : `The branch ${branch} is taken by ${who}. Ship from another branch: git switch -c <new-name>`;
}

/**
 * Give an open change its branch, once (rule 4): from its first run or its pull request on, until it lands. Saying the
 * one it has changes nothing, and another is refused, as is one that another change has. A run says a fork's branch by
 * its bare name (onBranch), and the change keeps the `owner:branch` its pull request gave it.
 */
export async function takeBranch(ctx: Ctx, change: CodeChange, at: { repository: string; branch: string }, now = Date.now()): Promise<CodeChange> {
  if (change.branch && onBranch(change.branch, at.branch)) at = { ...at, branch: change.branch };
  const repository = normalizeRepository(at.repository);
  if (change.repository && change.repository !== repository) throw changeRefusal("CONFLICT", `${change.short_id} is in ${change.repository}, not ${repository}`);
  if (change.branch && change.branch !== at.branch) throw changeRefusal("CONFLICT", `${change.short_id} is on ${change.branch}, not ${at.branch}`);
  const refused = await branchRefusal(ctx, repository, at.branch, change, async (held) => held.workspace === change.workspace);
  if (refused) throw changeRefusal("CONFLICT", refused);
  if (change.branch && change.repository && change.started_at) return change;
  return patched(ctx, change, { repository, branch: at.branch, branch_at: now, started_at: change.started_at ?? now }, now);
}

/** Put an open change on another branch, or refuse when another change has that one. Only runChange.ts moveRunBranch may ask: it knows when. */
export async function moveBranch(ctx: Ctx, change: CodeChange, branch: string, now: number): Promise<CodeChange> {
  const refused = await branchRefusal(ctx, change.repository!, branch, change, async (held) => held.workspace === change.workspace);
  if (refused) throw changeRefusal("CONFLICT", refused);
  return patched(ctx, change, { branch, branch_at: now }, now);
}

async function patched(ctx: Ctx, change: CodeChange, patch: Partial<CodeChange>, now: number): Promise<CodeChange> {
  await ctx.db.patch(change._id, { ...patch, updated_at: now });
  return { ...change, ...patch, updated_at: now };
}

// ── Its task, its words, its writers ─────────────────────────────────────────

/** Point a change at a task of its own workspace, or at none (rule 17). It grants nobody anything, and what was said on the change stays where it was said. */
export async function setTask(ctx: Ctx, change: CodeChange, task: Task | null, now = Date.now()): Promise<CodeChange> {
  if (same(task?._id, change.task_id)) return change;
  if (task?.carrier_of) throw changeRefusal("INVALID", `${task.short_id} only carries a run; it is no change's task`);
  if (task && (await resolveWorkspaceKey(ctx, task)) !== change.workspace) throw changeRefusal("CONFLICT", `${task.short_id} is in another workspace than ${change.short_id}`);
  const linked = await patched(ctx, change, { task_id: task?._id }, now);
  for (const id of [change.task_id, task?._id]) if (id) await settleLater(ctx, { task_id: id });
  return linked;
}

/** A person's own words for a change. */
export async function editWords(ctx: Ctx, change: CodeChange, words: { title?: string; summary?: string }, now = Date.now()): Promise<CodeChange> {
  const said = strongerWords(change, { source: "person", title: words.title, summary: words.summary });
  return Object.keys(said).length ? patched(ctx, change, said, now) : change;
}

/**
 * Record who wrote a change: one row per session, its files added to the ones it already had. A session the caller may
 * not read is left out, since the caller cannot know what it wrote.
 */
export async function setChangeWriters(ctx: Ctx, userId: Id<"users">, change: Pick<CodeChange, "_id" | "workspace">, writers: ReadonlyArray<ChangeWriterInput | { conversation: Conversation; paths: string[]; commit_subject?: string }>, now = Date.now()): Promise<void> {
  const rows: Doc<"code_change_writers">[] = await ctx.db.query("code_change_writers").withIndex("by_change", (q: any) => q.eq("change_id", change._id)).collect();
  const have = new Map(rows.map((r) => [String(r.conversation_id), r]));
  for (const w of writers.slice(0, WRITERS_MAX)) {
    const conv = "conversation" in w ? w.conversation : await resolveSessionConversation(ctx, userId, w.session);
    if (!conv) continue;
    const row = have.get(String(conv._id));
    const known = new Set(row?.paths ?? []);
    const added = [...new Set(w.paths)].filter((p) => p && !known.has(p));
    const subject = w.commit_subject?.trim().slice(0, 200) || undefined;
    if (row) {
      if (!added.length && (!subject || subject === row.commit_subject)) continue;
      const patch = { paths: [...row.paths, ...added].slice(0, WRITER_PATHS), path_count: Math.max(row.path_count, row.paths.length + added.length), ...(subject ? { commit_subject: subject } : {}) };
      await ctx.db.patch(row._id, patch);
      have.set(String(conv._id), { ...row, ...patch });
      continue;
    }
    if (have.size >= WRITERS_MAX) break;
    const fields = { change_id: change._id, conversation_id: conv._id, workspace: change.workspace, paths: added.slice(0, WRITER_PATHS), path_count: added.length, ...(subject ? { commit_subject: subject } : {}), created_at: now };
    have.set(String(conv._id), { _id: await ctx.db.insert("code_change_writers", fields), _creationTime: now, ...fields } as Doc<"code_change_writers">);
    await makePermanent(ctx, conv._id, "commit");
  }
}

// ── Finding or making ────────────────────────────────────────────────────────

export type ResolveChangeArgs = {
  change?: string;
  repository?: string;
  branch?: string;
  /** What the caller's checkout calls the repository's default branch. */
  default_branch?: string;
  /** Where the caller's checkout has that branch, so its landing is known by its head before anyone pushes it (CH9). */
  head_sha?: string;
  pr_number?: number;
  source: ChangeSource;
  checkout_key?: string;
  /** The session that ships it, by its id or its agent session's. */
  conversation_id?: string;
  /** The session that asked for it, when another one ships it. */
  asked_by?: string;
  task_id?: string;
  /** The caller named the task, so the change goes to its workspace. A task the session merely has never moves it (rule 15). */
  task_named?: boolean;
  title?: string;
  summary?: string;
  project_path?: string;
  writers?: ChangeWriterInput[];
};

export type Caller = {
  conv: Conversation | null;
  asked: Conversation | null;
  task: Task | null;
  /** null when nothing said where the caller is: a named change then answers for itself. */
  workspace: string | null;
  repository: string | undefined;
  /** The branch names no change is found by here. */
  defaults: ReadonlySet<string>;
  /** Why no change is made here until the caller says which readers they mean (rule 15). */
  crosses?: string;
};

/** What a start with no change says: the caller reads these words as "ship it without one" (cli flowChangeRecord KEEPS_NONE, lib/runChange). */
export const NOT_RECORDED = "Changes are not being recorded yet";
export const isNotRecorded = (error: unknown): boolean => String((error as any)?.data?.message ?? "").startsWith(NOT_RECORDED);

const folderOf = (args: ResolveChangeArgs) => args.project_path ?? (args.checkout_key ? args.checkout_key.slice(args.checkout_key.indexOf(":") + 1) : undefined);

const readersWords = async (ctx: Ctx, key: string): Promise<string> => {
  const at = parseWorkspaceKey(key);
  return at?.type === "team" ? `everyone in ${(await ctx.db.get(at.teamId))?.name ?? "the team"}` : "you alone";
};

/** The start's own refusal when its session's task has other readers than the change would (rule 15), or undefined. A task the caller may not read is not spoken of. */
async function crossing(ctx: Ctx, userId: Id<"users">, task: Task, workspace: string): Promise<string | undefined> {
  const key = await resolveWorkspaceKey(ctx, task);
  if (task.carrier_of || key === workspace || !(await workspaceGrantsAccess(ctx, userId, key))) return undefined;
  return `${task.short_id} is read by ${await readersWords(ctx, key)}, and this change would be read by ${await readersWords(ctx, workspace)}. Say which you mean: --task ${task.short_id} makes the change where the task is, --task none leaves the task out, and --change chg-N takes a change there is`;
}

/** Who asks and where they are (rule 14): the named task's workspace, else the session's, else the folder's rule. */
async function callerOf(ctx: Ctx, userId: Id<"users">, args: ResolveChangeArgs): Promise<Caller> {
  const conv = args.conversation_id ? await resolveSessionConversation(ctx, userId, args.conversation_id) : null;
  // A change takes its session's key and wakes it, so it is the caller's own session.
  if (args.conversation_id && !(conv && (await isConversationOwner(ctx, userId, conv)))) throw changeRefusal("NOT_FOUND", "Session not found");
  const asked = args.asked_by ? await resolveSessionConversation(ctx, userId, args.asked_by) : null;
  const folder = folderOf(args);
  let task: Task | null = args.task_id ? (args.task_named ? await requireTaskByRef(ctx as any, userId, args.task_id) : await taskByRef(ctx as any, args.task_id.trim())) : null;

  const recorded = !args.repository && !conv?.git_remote_url ? await recordedRepoForFolder(ctx, userId, folder ?? null) : null;
  const remote = conv?.git_remote_url ?? recorded?.git_remote_url ?? null;
  const workspace = task && args.task_named ? await resolveWorkspaceKey(ctx, task)
    : conv ? computeWorkspaceKey({ user_id: userId }, conv)
    : folder ? computeWorkspaceKey({ user_id: userId }, await resolveCreationPrivacy(ctx, userId, folder, undefined, undefined, remote))
    : null;
  if (workspace && !(await workspaceGrantsAccess(ctx, userId, workspace))) throw changeRefusal("FORBIDDEN", "You are not in the workspace this change belongs to");
  // A task the session merely has, in another workspace, is no reason to go there: nothing is made until the caller says.
  const crosses = task && !args.task_named && workspace ? await crossing(ctx, userId, task, workspace) : undefined;
  if (task && !args.task_named && (task.carrier_of || !workspace || (await resolveWorkspaceKey(ctx, task)) !== workspace)) task = null;
  if (task?.carrier_of) {
    const carried: CodeChange | null = await ctx.db.get(task.carrier_of);
    throw changeRefusal("CONFLICT", `${task.short_id} only carries a run of ${carried?.short_id ?? "a change"}${carried ? `; name the change: --change ${carried.short_id}` : ""}`);
  }

  const key = args.repository ? normalizeRepository(args.repository) : repositoryKeyOfRemote(remote ?? undefined);
  const repository = key ? normalizeRepository(key) : undefined;
  return { conv, asked, task, workspace, repository, defaults: await defaultBranchesOf(ctx, { repository, workspace }, args.default_branch), ...(crosses ? { crosses } : {}) };
}

/** Refuse a start on a change that is over. A landed one alone may be named: its deploy goes on, with no new code. */
function requireTakesCode(change: CodeChange, args: Pick<ResolveChangeArgs, "source" | "writers">): void {
  const another = "Start another change: ship again without naming this one";
  if (change.landed_at && (args.source !== "named" || args.writers?.length)) throw changeRefusal("CONFLICT", `${change.short_id} has landed. ${another}`);
  if (isDropped(change)) throw changeRefusal("CONFLICT", `${change.short_id} was dropped. ${another}, from a new branch`);
}

/** One of several open changes is a person's to pick. */
function theOne(rows: CodeChange[], whose: string): CodeChange | null {
  if (rows.length > 1) throw changeRefusal("CONFLICT", `${whose} has ${rows.length} open changes: ${rows.map((c) => c.short_id).join(", ")}. Name one with --change`);
  return rows[0] ?? null;
}

/** The changes a start with no branch of its own, or on `branch`, may go on with: not shipping, in its repository, on that branch or on none, for its task or for none. */
async function takeable(ctx: Ctx, rows: CodeChange[], who: Caller, branch: string | null): Promise<CodeChange[]> {
  const out: CodeChange[] = [];
  for (const c of rows) {
    if (!changeOpen(c) || c.workspace !== who.workspace || (c.repository && c.repository !== who.repository)) continue;
    if ((branch && c.branch && c.branch !== branch) || (c.task_id && who.task && !same(c.task_id, who.task._id))) continue;
    if (!(await liveRunOfChange(ctx, c))) out.push(c);
  }
  return out;
}

/** Refuse a session's start whose files a change of it is already shipping, or may be: this start or that change does not say all of them. */
async function requireOwnFiles(ctx: Ctx, rows: CodeChange[], who: Caller, args: ResolveChangeArgs): Promise<void> {
  const edits = new Set((args.writers ?? []).flatMap((w) => w.paths));
  for (const change of rows) {
    if (!changeOpen(change) || change.repository !== who.repository || !(await liveRunOfChange(ctx, change))) continue;
    const written: Doc<"code_change_writers">[] = await ctx.db.query("code_change_writers").withIndex("by_change", (q: any) => q.eq("change_id", change._id)).collect();
    const mine = written.filter((w) => same(w.conversation_id, who.conv?._id));
    const shared = mine.flatMap((w) => w.paths).find((p) => edits.has(p));
    if (shared) throw changeRefusal("CONFLICT", `${change.short_id} is already shipping ${shared}. Wait for it, or ship the rest with --only`);
    if (!edits.size || !written.length || mine.some((w) => !w.paths.length || w.path_count > w.paths.length)) throw changeRefusal("CONFLICT", `${change.short_id} is already shipping this session's edits, and not all of its files are known. Wait for it`);
  }
}

/** The change a start means when it names none (rule 2): the one on its branch or its pull request, else its session's open one, else its task's. Null makes one. */
async function findChange(ctx: Ctx, userId: Id<"users">, args: ResolveChangeArgs, who: Caller, pull: Pull | null): Promise<CodeChange | null> {
  const { workspace, repository } = who;
  const branch = args.source === "pr" && pull ? pullBranch(pull, who.defaults) : args.source === "session" ? null : branchKey(args.branch, who.defaults);
  if (args.source === "pr") {
    if (!args.pr_number || !repository) throw changeRefusal("INVALID", "A pull request is its repository and its number");
    // One codecast never heard of is known by the branch the start says.
    if (!pull && !branch) throw changeRefusal("NOT_FOUND", `Pull request #${args.pr_number} of ${repository} is not one codecast knows, or not one you may read`);
    if (pull && pull.state !== "open") throw changeRefusal("INVALID", `Pull request #${pull.number} is ${pull.state}`);
  }
  if (args.source === "branch") {
    if (!args.branch?.trim()) throw changeRefusal("INVALID", "Say which branch");
    if (!branch) throw changeRefusal("INVALID", `${args.branch} is the default branch: it carries everyone's work, so it is no change's`);
    if (!repository) throw changeRefusal("INVALID", "Say which repository the branch is in");
  }
  if (branch && repository) {
    const held = await holderOf(ctx, repository, branch);
    if (held && !held.landed_at) {
      const refused = held.closed_at || !(await canReadChange(ctx, userId, held)) || (args.source === "named" && args.title);
      if (refused) throw changeRefusal("CONFLICT", (await branchRefusal(ctx, repository, branch, null, (c) => canReadChange(ctx, userId, c)))!);
      return held;
    }
    // One made for this branch that no run has taken yet.
    const waiting = workspace ? await waitingOn(ctx, repository, branch, workspace) : null;
    if (waiting) return waiting;
  }
  // `cast change create`: a person makes one.
  if (args.source === "named" && args.title) return null;
  if (args.source === "pr") return null;
  if (args.source === "checkout") {
    if (!/^[^:]+:.+/.test(args.checkout_key ?? "")) throw changeRefusal("INVALID", "A shared checkout is its device and its folder");
    const rows: CodeChange[] = await ctx.db.query("code_changes").withIndex("by_workspace_checkout", (q: any) => q.eq("workspace", workspace).eq("checkout_key", args.checkout_key)).order("desc").take(LOOK_BACK);
    return rows.find((c) => changeOpen(c) && c.repository === repository) ?? null;
  }
  if (args.source === "session" && !who.conv) throw changeRefusal("INVALID", "A session's edits need the session");
  if (who.conv) {
    const rows: CodeChange[] = await ctx.db.query("code_changes").withIndex("by_writer", (q: any) => q.eq("writer_conversation_id", who.conv!._id)).order("desc").take(LOOK_BACK);
    const its = theOne(await takeable(ctx, rows, who, branch), "This session");
    if (its) return its;
    if (args.source === "session") await requireOwnFiles(ctx, rows, who, args);
  }
  if (!who.task) return null;
  const open = (await changesOfTask(ctx, who.task._id)).filter((c) => changeOpen(c) && !changeReserved(c));
  // `--task ct-N` alone means the task's change even while it ships: the start then says that it does.
  const task = args.source === "named" ? open : await takeable(ctx, open, who, branch);
  return theOne(task, who.task.short_id);
}

/** The change's words from what is at hand, strongest first (rule 16), of what every reader of the change may read. */
function wordsFor(args: ResolveChangeArgs, who: Caller, pull: Pull | null): Parameters<typeof firstWords>[0] {
  const paths = [...new Set((args.writers ?? []).flatMap((w) => w.paths))];
  const told = pull && who.workspace === `team:${pull.team_id}` ? pull : null;
  return [
    { source: who.conv ? "writer" : "person", title: args.title, summary: args.summary },
    { source: "pull_request", title: told?.title, summary: firstParagraph(told?.body) },
    { source: "task", title: who.task?.title },
    { source: "files", title: filesTitle(paths, args.source === "checkout" ? folderOf(args) : null) },
    { source: "branch", title: args.branch ?? pull?.head_ref },
  ];
}

/** Make the change of a start that found none. Refused in the words a start goes on without one for: while changes are not being recorded, and for a person outside the team that follows the repository (rule 3). */
export async function makeChange(ctx: Ctx, userId: Id<"users">, args: ResolveChangeArgs, who: Caller & { workspace: string }, pull: Pull | null, now: number): Promise<CodeChange> {
  if (!(await mints(ctx, who.repository))) throw changeRefusal("CONFLICT", NOT_RECORDED);
  const team = who.repository ? await resolveTeamForRepository(ctx, who.repository) : null;
  if (team && !(await isTeamMember(ctx, userId, team))) throw changeRefusal("CONFLICT", `${NOT_RECORDED} for people outside the team that follows ${who.repository}`);
  if (who.crosses) throw changeRefusal("CONFLICT", who.crosses);
  if (who.task && (await resolveWorkspaceKey(ctx, who.task)) !== who.workspace) throw changeRefusal("CONFLICT", `${who.task.short_id} is in another workspace than its change would be`);

  const branch = args.source === "pr" && pull ? pullBranch(pull, who.defaults) : args.source === "session" ? null : branchKey(args.branch, who.defaults);
  const words = firstWords(wordsFor(args, who, pull));
  const ws = parseWorkspaceKey(who.workspace);
  const fields = {
    short_id: await nextShortId(ctx.db, "chg"),
    user_id: userId,
    workspace: who.workspace,
    ...(ws?.type === "team" ? { team_id: ws.teamId } : {}),
    title: words.title ?? "New change",
    title_source: words.title_source ?? ("branch" as const),
    ...(words.summary ? { summary: words.summary, summary_source: words.summary_source } : {}),
    source: args.source,
    ...(who.repository ? { repository: who.repository } : {}),
    ...(branch ? { branch } : {}),
    ...(branch && args.head_sha && /^[0-9a-f]{40}$/.test(args.head_sha) ? { head_sha: args.head_sha, head_at: now } : {}),
    ...(args.source === "checkout" ? { checkout_key: args.checkout_key } : {}),
    ...(who.conv ? { writer_conversation_id: who.conv._id } : {}),
    ...(who.asked ? { asked_by_conversation_id: who.asked._id } : {}),
    ...(who.task ? { task_id: who.task._id } : {}),
    ...(args.source === "pr" && pull ? { pr_number: pull.number, started_at: now } : {}),
    created_at: now,
    updated_at: now,
  };
  const id = await ctx.db.insert("code_changes", fields);
  for (const conv of [who.conv?._id, who.asked?._id]) if (conv) await makePermanent(ctx, conv, "workflow");
  return { _id: id, _creationTime: now, ...fields } as CodeChange;
}

/**
 * The change a caller means, found or made (rule 2). Finding works whatever `change_minting` says; making asks it. One
 * whose readers are other than the start's own is taken only by name (rule 15).
 */
export async function resolveChange(ctx: Ctx, userId: Id<"users">, args: ResolveChangeArgs, now = Date.now()): Promise<{ change: CodeChange; made: boolean }> {
  try {
    return await findOrMake(ctx, userId, args, now);
  } catch (error) {
    // While nothing is recorded, only a change that is there can refuse a start that names none (rule 1).
    const code = (error as any)?.data?.code;
    if (args.change || !code || code === "CONFLICT" || (await mints(ctx, args.repository))) throw error;
    throw changeRefusal("CONFLICT", NOT_RECORDED);
  }
}

async function findOrMake(ctx: Ctx, userId: Id<"users">, args: ResolveChangeArgs, now: number): Promise<{ change: CodeChange; made: boolean }> {
  const who = await callerOf(ctx, userId, args);
  let found: CodeChange | null;
  let pull: Pull | null = null;
  if (args.change) {
    found = await changeByRef(ctx, args.change);
    // Not yours and not there read the same.
    if (!found || !(await canReadChange(ctx, userId, found))) throw changeRefusal("NOT_FOUND", `${args.change} not found`);
    requireTakesCode(found, args);
  } else {
    if (!who.workspace) throw changeRefusal("INVALID", "Say where the change is: run this in its folder, or name its task or the change");
    const row = args.pr_number && who.repository ? await prByNumber(ctx as any, who.repository, args.pr_number) : null;
    pull = row && (await canAccessPullRequest(ctx, userId, row)) ? row : null;
    found = await findChange(ctx, userId, args, who, pull);
    if (found && found.workspace !== who.workspace) throw changeRefusal("CONFLICT", `${found.short_id} is read by other people than this start would be. If it is the one you mean, name it: --change ${found.short_id}`);
  }

  let change = found ?? (await makeChange(ctx, userId, args, { ...who, workspace: who.workspace! }, pull, now));
  if (!changeOpen(change)) return { change, made: false };
  if (found) {
    if (who.task && args.task_named) change = await setTask(ctx, change, who.task, now);
    const links: Partial<CodeChange> = {
      ...(who.repository && !change.repository ? { repository: who.repository } : {}),
      ...(who.conv && !change.writer_conversation_id ? { writer_conversation_id: who.conv._id } : {}),
      ...(who.asked && !change.asked_by_conversation_id ? { asked_by_conversation_id: who.asked._id } : {}),
    };
    if (Object.keys(links).length) change = await patched(ctx, change, links, now);
    // A title the start brings is the caller's own word for it.
    if (args.title || args.summary) {
      const said = strongerWords(change, { source: who.conv ? "writer" : "person", title: args.title, summary: args.summary });
      if (Object.keys(said).length) change = await patched(ctx, change, said, now);
    }
  }
  // The sessions the caller says wrote it, else the shipping session alone for its own edits.
  if (args.writers?.length) await setChangeWriters(ctx, userId, change, args.writers, now);
  else if (args.source === "session" && who.conv) await setChangeWriters(ctx, userId, change, [{ conversation: who.conv, paths: [] }], now);
  return { change, made: !found };
}

/** What `/cli/code-changes/resolve` answers. */
export async function resolveChangeCore(ctx: Ctx, userId: Id<"users">, args: ResolveChangeArgs, now = Date.now()): Promise<ResolvedChange> {
  const { change, made } = await resolveChange(ctx, userId, args, now);
  return {
    change_id: String(change._id), short_id: change.short_id, workspace: change.workspace, branch: change.branch ?? null, worktree: change.worktree ?? null,
    task_id: change.task_id ? String(change.task_id) : null, landed: !!change.landed_at, made,
  };
}

// ── A person's Drop ──────────────────────────────────────────────────────────

/** Every run that ships a dropped change: its current one, and any on its branch that has no change. */
async function runsToStop(ctx: Ctx, change: CodeChange): Promise<Doc<"workflow_runs">[]> {
  const own = await liveRunOfChange(ctx, change);
  const out = own ? [own] : [];
  if (!change.repository || !change.branch) return out;
  // A run on a fork's branch says its bare name, which may be a branch of ours too: its pull request tells the two apart.
  const branch = change.branch.slice(change.branch.indexOf(":") + 1);
  const onIt = (run: Doc<"workflow_runs">) => branch === change.branch || (!!run.pr && run.pr.number === change.pr_number);
  for (const run of await liveRunsBy(ctx, "by_repository_branch_status", { repository: change.repository, branch })) if (!run.change_id && onIt(run) && (await shipsChange(ctx, run))) out.push(run);
  return out;
}

/**
 * A person's Drop, which is final (rule 11): the record closes, what people approved on it and the presses that name it
 * are taken back, and its runs stop, all or nothing: a run the caller may not stop refuses the whole. A run that was
 * told it may push refuses it for that moment (rule 9). Closing the pull request takes GitHub, so an open one is
 * named for the caller to close.
 */
export async function dropByPerson(ctx: Ctx, userId: Id<"users">, change: CodeChange, note?: string, now = Date.now()): Promise<{ short_id: string; dropped: boolean; pull_request: { repository: string; number: number } | null }> {
  if (change.landed_at) throw changeRefusal("CONFLICT", `${change.short_id} has landed. Revert it instead`);
  const pull = change.repository && change.pr_number ? await prByNumber(ctx as any, change.repository, change.pr_number) : null;
  const answer = { short_id: change.short_id, pull_request: pull?.state === "open" ? { repository: change.repository!, number: pull.number } : null };
  if (change.closed_at) return { ...answer, dropped: false };
  const landing = await goingOntoMain(ctx, change, now);
  if (landing) throw changeRefusal("CONFLICT", landing);
  const said = note?.trim().slice(0, 2000);
  await patched(ctx, change, { closed_at: now, closed_by: userId, ...(said ? { closed_note: said } : {}) }, now);
  const approvals: Doc<"change_approvals">[] = await ctx.db.query("change_approvals").withIndex("by_change_key", (q: any) => q.eq("change_id", change._id)).collect();
  for (const a of approvals) if (!a.revoked_at) await ctx.db.patch(a._id, { revoked_at: now });
  // The caller must be one who may stop its run. One with no change in another workspace is not theirs to know, so it stops in its owner's name.
  for (const run of await runsToStop(ctx, change)) {
    const here = !!run.change_id || (await resolveWorkspaceKey(ctx, run)) === change.workspace;
    await ctx.runMutation(internal.codeChangesSweep.stopRun, { run_id: run._id, ...(here ? { user_id: userId } : { user_id: run.user_id, said: "Its branch was a change's that was dropped" }) });
  }
  await ctx.scheduler?.runAfter(0, internal.codeChangesSweep.repostApprovals, { change_id: change._id });
  await settleLater(ctx, { change_id: change._id });
  return { ...answer, dropped: true };
}
