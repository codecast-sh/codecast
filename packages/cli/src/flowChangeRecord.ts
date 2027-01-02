// The change a `cast flow run` ships, as its own record (docs/architecture/changes.md CH7, CH11): asking the server for
// it, and what the run it starts is told. A server that records no changes leaves the start on its task as it always was;
// any other refusal stops it, in the server's words.
import * as fs from "node:fs";
import { changeRefOf, type ChangeSource, type CodeChangeDetail, type CodeChangeRow, type ResolvedChange } from "@codecast/shared/contracts/codeChange";
import { isOlderBackendRefusal } from "./castApi.js";
import { pendingStart } from "./flowRunSubject.js";
import { spawnSync } from "./proc.js";
import type { FlowDeps } from "./flowCommand.js";
import type { previewCheckoutChange, previewSessionChange } from "./workflow/flowChange.js";
import type { UnpushedCommit } from "./workflow/unpushedCommits.js";
import type { WorkflowGraph } from "./workflow/types.js";
import { lineRunDir, runNameOfBranch, runSlug, slugPart } from "./workflow/runNames.js";

type Post = Pick<FlowDeps, "cliPost">;
type Preview = Awaited<ReturnType<typeof previewSessionChange>>;
type Pass = Awaited<ReturnType<typeof previewCheckoutChange>>;
export type ChangeWriter = { session: string; paths: string[]; commit_subject?: string };

const LIVE = ["pending", "running", "paused"];
/** Paths named across every writer: one request holds at most this many of anything. */
const PATHS_MAX = 5_000;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const wordsOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).trim();

/** The change must not start, in words to print. */
export class ChangeRefused extends Error {}

/** A change as a start uses it. */
export type FlowChange = {
  short_id: string;
  change_id: string;
  workspace: string;
  branch: string | null;
  worktree: string | null;
  /** The task it is for, by short id. */
  task?: string;
  title: string;
  summary?: string;
  source: ChangeSource;
  repository?: string;
  pr_number?: number;
};

/** One row per session, its files together; the first commit it is named with gives its subject. */
export function mergeWriters(rows: ReadonlyArray<ChangeWriter>): ChangeWriter[] {
  const by = new Map<string, ChangeWriter>();
  let left = PATHS_MAX;
  for (const r of rows) {
    if (!r.session) continue;
    const w = by.get(r.session) ?? { session: r.session, paths: [] };
    const added = [...new Set(r.paths)].filter((p) => !w.paths.includes(p)).slice(0, left);
    left -= added.length;
    w.paths.push(...added);
    if (r.commit_subject && !w.commit_subject) w.commit_subject = r.commit_subject;
    by.set(r.session, w);
  }
  return [...by.values()];
}

const fromCommits = (commits: ReadonlyArray<UnpushedCommit> | undefined): ChangeWriter[] =>
  [...(commits ?? [])].reverse().flatMap((c) => (c.session ? [{ session: c.session, paths: c.files, commit_subject: c.subject }] : []));

/**
 * Who wrote the change and which files: the session whose edits it is and whoever else is in them, a pass's groups, or
 * a branch's commits by their session trailers. Whose account ran the flow says nothing about who did the work.
 */
export async function changeWriters(top: string, of: { preview?: Preview | null; pass?: Pass | null; branch?: string }): Promise<ChangeWriter[]> {
  if (of.preview) {
    const p = of.preview;
    return mergeWriters([
      { session: p.conversation ?? p.session, paths: p.paths },
      ...p.shared.flatMap((s) => s.also.map((session) => ({ session, paths: [s.path] }))),
      ...fromCommits(p.unpushed),
    ]);
  }
  if (of.pass) {
    return mergeWriters([
      ...of.pass.groups.flatMap((g) => { const session = g.session?.conversation_id ?? g.session?.id; return session ? [{ session, paths: g.paths, commit_subject: g.message.split("\n")[0] }] : []; }),
      ...fromCommits(of.pass.unpushed),
    ]);
  }
  if (!of.branch) return [];
  const { unpushedCommits } = await import("./workflow/unpushedCommits.js");
  const { upstreamRef } = await import("./land/shipCheckout.js");
  const upstream = await upstreamRef(top).catch(() => null);
  return upstream ? mergeWriters(fromCommits(await unpushedCommits(top, of.branch, upstream).catch(() => []))) : [];
}

const git = (top: string, ...args: string[]) => { const r = spawnSync("git", ["-C", top, ...args], { encoding: "utf-8" }); return r.status === 0 ? String(r.stdout).trim() : ""; };
/** What this checkout calls the default branch, whose name is never a change's (CH7). */
export const defaultBranchOf = (top: string): string | undefined => git(top, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD").replace(/^origin\//, "") || undefined;

/** The commit a branch stands at here. */
export const branchHead = (top: string, branch: string): string | undefined => git(top, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`) || undefined;

/** This checkout's key as a change made from it holds it. */
export async function checkoutKey(top: string): Promise<string> {
  const { deviceId } = await import("./remote/device.js");
  return `${deviceId()}:${top}`;
}

export type ResolveStart = {
  top: string;
  graph: Pick<WorkflowGraph, "name">;
  /** The change the caller named. */
  change?: string;
  source: Exclude<ChangeSource, "named">;
  branch?: string;
  pr?: number;
  task?: string;
  /** The caller named the task, so the change goes to its workspace. */
  taskNamed?: boolean;
  preview?: Preview | null;
  pass?: Pass | null;
  /** The session shipping it, and the one that asked when another ships it. */
  conversation?: string;
  askedBy?: string;
  title?: string;
  summary?: string;
};

/** What `/cli/code-changes/resolve` is asked. */
export async function resolveBody(o: ResolveStart): Promise<Record<string, unknown>> {
  const { readLocalGitContext } = await import("./prCommand.js");
  const repository = readLocalGitContext(o.top).repository;
  const default_branch = defaultBranchOf(o.top);
  const writers = await changeWriters(o.top, o);
  // A branch's own head, so a landing made outside any flow is found by it (CH9). A session's or a pass's is frozen later.
  const head_sha = o.source === "branch" && o.branch ? branchHead(o.top, o.branch) : undefined;
  return {
    source: o.source,
    ...(o.change ? { change: o.change } : {}),
    ...(repository ? { repository } : {}),
    ...(default_branch ? { default_branch } : {}),
    ...(o.branch ? { branch: o.branch } : {}),
    ...(head_sha ? { head_sha } : {}),
    ...(o.pr ? { pr_number: o.pr } : {}),
    ...(o.source === "checkout" ? { checkout_key: await checkoutKey(o.top) } : {}),
    ...(o.conversation ? { conversation_id: o.conversation } : {}),
    ...(o.askedBy && o.askedBy !== o.conversation ? { asked_by: o.askedBy } : {}),
    ...(o.task ? { task_id: o.task, ...(o.taskNamed ? { task_named: true } : {}) } : {}),
    ...(o.title ? { title: o.title } : {}),
    ...(o.summary ? { summary: o.summary } : {}),
    ...(writers.length ? { writers } : {}),
    project_path: o.top,
  };
}

/** A server that keeps no changes: one from before them, or with minting off. */
const KEEPS_NONE = /no \/cli\/code-changes\/\w+ route|not being recorded yet/;

/** Whether a refusal says the change must not start, rather than that the server keeps none for it or did not answer. */
function stopsStart(err: unknown, named: boolean): boolean {
  const status = (err as { status?: number })?.status;
  const said = wordsOf(err);
  if (KEEPS_NONE.test(said) || isOlderBackendRefusal(err)) return named;
  return status !== undefined && status < 500;
}

/** A change by its id, as a start uses it. Null when it cannot be read. */
async function flowChangeOf(deps: Post, found: Pick<ResolvedChange, "short_id" | "change_id" | "workspace">): Promise<{ change: FlowChange; detail: CodeChangeDetail } | null> {
  const detail: CodeChangeDetail | null = await deps.cliPost("/cli/code-changes/get", { change: found.short_id }, { throwOnError: true }).catch(() => null);
  if (!detail) return null;
  return {
    detail,
    change: {
      short_id: found.short_id, change_id: found.change_id, workspace: found.workspace, branch: detail.branch ?? null, worktree: detail.worktree ?? null, title: detail.title, source: detail.source,
      ...(detail.summary ? { summary: detail.summary } : {}),
      ...(detail.task && "short_id" in detail.task ? { task: detail.task.short_id } : {}),
      ...(detail.repository ? { repository: detail.repository } : {}),
      ...(detail.pr_number ? { pr_number: detail.pr_number } : {}),
    },
  };
}

/**
 * The change this start is of, found or reserved (CH7), or null when the server records none: `why` then says so. A
 * reservation holds no branch until a run takes it, and a retry of a start that failed finds it again by the same
 * session, branch or checkout. Throws ChangeRefused when it must not start: another run ships the same code, the change
 * is over, or the caller may not write it.
 */
export async function resolveFlowChange(deps: Post, o: ResolveStart, why: (line: string) => void = () => {}): Promise<FlowChange | null> {
  // A session codecast never synced has no conversation the server could tie the edits to.
  if (o.source === "session" && !o.conversation && !o.change) return null;
  const body = await resolveBody(o);
  const post = (b: Record<string, unknown>): Promise<ResolvedChange> => deps.cliPost("/cli/code-changes/resolve", b, { throwOnError: true });
  let found: ResolvedChange;
  try {
    found = await post(body).catch((err: unknown) => {
      // A branch is a change whoever ships it: a session the server does not hold for this caller only goes unnamed.
      if (o.source === "session" || !body.conversation_id || !/Session not found/.test(wordsOf(err))) throw err;
      const { conversation_id: _none, ...rest } = body;
      return post(rest);
    });
  } catch (err) {
    if (stopsStart(err, !!o.change)) throw new ChangeRefused(wordsOf(err));
    // A server that records no changes is the ordinary case until it does: only a real failure is worth a line.
    if (!KEEPS_NONE.test(wordsOf(err)) && !isOlderBackendRefusal(err)) why(`no change is recorded for this run: ${wordsOf(err)}`);
    return null;
  }
  if (!found?.short_id) { why("no change is recorded for this run: the server did not name one"); return null; }
  if (o.change && changeRefOf(o.change) && changeRefOf(o.change) !== found.short_id) throw new ChangeRefused(`${o.change} was named and the server answered with ${found.short_id}, so nothing was started`);
  if (found.landed) throw new ChangeRefused(landedWords(found.short_id));
  const read = await flowChangeOf(deps, found);
  if (!read) throw new ChangeRefused(`${found.short_id} could not be read, so nothing was started: run this again`);
  const live = read.detail.runs.find((r) => ("private" in r ? r.live : LIVE.includes(r.status)));
  if (live) throw new ChangeRefused(`A run of ${found.short_id} is live${"private" in live ? "" : ` (${live.status})`}; it reads the change again when you end your turn, so don't start it again`);
  // Frozen edits never go over a branch a person made, and the server takes no second branch for a change.
  const { branch } = read.change;
  if (branch && !runNameOfBranch(branch) && (o.source === "session" || o.source === "checkout")) throw new ChangeRefused(`${found.short_id} is on the branch ${branch}, so these edits cannot be frozen as it: commit them there and run cast flow run --branch ${branch}, or close it with cast change drop ${found.short_id} and run this again`);
  return { ...read.change, source: o.source };
}

const landedWords = (ref: string) => `${ref} is on main already, so running it lands nothing. Where it is live: cast line deploy targets. New work is another change: run this again without --change`;

/** What `cast flow run --change chg-N` runs on: the subject its flags would have named. */
export type NamedSubject = { branch: string } | { pr: string } | { checkout: true } | { session: string };

/**
 * Where a named change's code is: the checkout it was made from, the calling session's own edits when it wrote them
 * (or named the change before shipping it), its pull request, else its branch. `told`: the caller said beside it where
 * the code is, so only the change's id is read; a change named before it had any code gets it that way.
 */
export async function namedChange(deps: Post, ref: string, at: { top: string; session?: string; told?: boolean; hasOwnEdits: (session: string) => Promise<boolean> }): Promise<{ short_id: string; subject: NamedSubject | null }> {
  const short_id = changeRefOf(ref);
  if (!short_id) throw new ChangeRefused(`${ref} is no change: name one as chg-N (cast change ls)`);
  const change: CodeChangeDetail = await deps.cliPost("/cli/code-changes/get", { change: short_id }, { throwOnError: true }).catch((err: unknown) => { throw new ChangeRefused(wordsOf(err)); });
  if (change.landed_at) throw new ChangeRefused(landedWords(short_id));
  if (at.told) return { short_id, subject: null };
  if (change.source === "checkout" && change.checkout_key === await checkoutKey(at.top)) return { short_id, subject: { checkout: true } };
  const writer = change.writer && "conversation_id" in change.writer ? change.writer.conversation_id : null;
  const wrote = !!at.session && (writer ? writer === at.session || writer.startsWith(at.session) : change.source === "named" && !change.writer);
  // Code already on a pull request or a branch a person made is read there.
  const edits = change.source === "session" || (change.source === "named" && !change.pr_number);
  const frozen = !change.branch || !!runNameOfBranch(change.branch);
  const holds = wrote && edits && frozen && (await at.hasOwnEdits(at.session!));
  if (holds) return { short_id, subject: { session: at.session! } };
  if (change.pr_number && !(change.branch && git(at.top, "rev-parse", "--verify", "--quiet", `refs/heads/${change.branch}`))) return { short_id, subject: { pr: String(change.pr_number) } };
  if (change.branch) return { short_id, subject: { branch: change.branch } };
  throw new ChangeRefused(`${short_id} has no branch or pull request yet${wrote ? ", and this session has no uncommitted edits here to ship as it: make them first" : ": run it from the session that wrote it"}, or name its code with --branch or --pr`);
}

/** The branch a task's one open change is on, for a start that names the task alone; null when it has none or several. */
export async function taskChangeBranch(deps: Post, task: string): Promise<string | null> {
  const open: CodeChangeRow[] = await deps.cliPost("/cli/code-changes/list", { task, open: true, limit: 2 }, { throwOnError: true }).catch(() => []);
  return Array.isArray(open) && open.length === 1 ? open[0].branch ?? null : null;
}

/** Whether a run of this flow may start with no task here: it opted in, and neither it nor this repository's own commands name one. */
export async function runsWithoutTask(graph: WorkflowGraph, top: string): Promise<boolean> {
  const [{ runsTaskless }, { lineProfileVars, loadLineProfile }] = await Promise.all([import("./workflow/namesTask.js"), import("./lineProfile.js")]);
  // A profile that cannot be read may name one, so its runs keep a task.
  try { return runsTaskless(graph, lineProfileVars(loadLineProfile(top).profile)); } catch { return false; }
}

/**
 * The name the run's branch, worktree and directory share. A change whose branch a run made keeps that name, whichever
 * flow made it, and so does one an earlier run here worked on in a worktree of its own.
 */
export function flowRunName(graph: Pick<WorkflowGraph, "name">, o: { top: string; change?: Pick<FlowChange, "short_id" | "branch" | "worktree"> | null; task?: string }): string {
  if (!o.change) return runSlug(graph, { task_id: o.task ?? "" }, "run");
  const kept = o.change.worktree;
  if (kept && kept.startsWith(`${slugPart(graph.name)}-`) && fs.existsSync(lineRunDir(o.top, kept))) return kept;
  return runNameOfBranch(o.change.branch) ?? runSlug(graph, { change_id: o.change.short_id }, "run");
}

/** The branch the run's edits are frozen onto: the one an earlier run of the change made, wherever that ran, else its own name's. */
export const flowRunBranch = (change: Pick<FlowChange, "branch"> | null, runName: string): string => (change && runNameOfBranch(change.branch) ? change.branch! : `codecast/${runName}`);

type Cast = (args: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>;

/** What follows once a run has begun: its start's file goes, and a summary no change holds is said on the task the run was already on. */
export const startBegan = (cast: Cast, o: { top: string; startFile: string | null; task?: string; summary?: string }) => async (): Promise<void> => {
  if (o.startFile) pendingStart.forget(o.startFile);
  const summary = o.summary?.trim();
  if (!summary || !o.task) return;
  const said = await cast(["task", "comment", "-t", "progress", "--", o.task, summary], o.top);
  if (said.code !== 0) sayDim(`the summary was not put on ${o.task}: ${(said.err || said.out).trim().split("\n").pop()}`);
};

/** What the start hands the run beside the change's id (`cast workflow run --change-facts`). */
export type ChangeFacts = { branch?: string; repository?: string; pr_number?: number; source?: ChangeSource; needs_task?: true };
export const changeFacts = (change: FlowChange, o: { branch?: string; needsTask?: boolean }): ChangeFacts => ({
  ...(o.branch ? { branch: o.branch } : {}),
  ...(change.repository ? { repository: change.repository } : {}),
  ...(change.pr_number ? { pr_number: change.pr_number } : {}),
  source: change.source,
  ...(o.needsTask ? { needs_task: true as const } : {}),
});

/** What a start with no summary says to the session that ships it: a person reads that first (CH6). */
export const askForSummary = (change: Pick<FlowChange, "short_id">): string =>
  `${change.short_id} has no summary yet, and it is what a person reads first. Say what the change does and why, in a sentence or two:\n  cast change edit ${change.short_id} --summary "<what it does and why>"`;

export const sayDim = (line: string) => console.error(dim(`  ${line}`));
