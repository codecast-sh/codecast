// Who and what a `cast flow run` is about (flows.md FL4): the session behind it and the one it tells about its
// spawner, the task a session is bound to, and the change a run on a task named alone works on.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { runNameOfBranch } from "./workflow/runNames.js";
import { spawnSync } from "./proc.js";
import { defaultConfigDir } from "./config/configDir.js";
import type { FlowDeps } from "./flowCommand.js";
import { unpushedCommits, type UnpushedCommit } from "./workflow/unpushedCommits.js";

/** A session's inbox row, from any ref to it (its codecast id, short id or agent session id); null when unreadable. */
async function sessionRowOf(ref: string, deps: Pick<FlowDeps, "cliPost">): Promise<any | null> {
  const read = await deps.cliPost("/cli/inbox", { session_ids: [ref], show_all: true, limit: 5 }).catch(() => null);
  const rows: any[] = read?.sessions ?? [];
  return rows.find((r) => r.id === ref) ?? (rows.length === 1 ? rows[0] : null);
}

/** A session's own title, when it has one worth naming a change by. */
export async function sessionTitleOf(conversation: string, deps: Pick<FlowDeps, "cliPost">): Promise<string | null> {
  const row = await sessionRowOf(conversation, deps);
  const t = String(row?.short_title || row?.title || "").trim();
  return t && t !== "New Session" ? t.slice(0, 120) : null;
}

/** What a session's change is named, and so its landing commit's subject: the title of the task it runs on, which the
 *  session set for this work, else the session's own title. */
export async function changeTitleOf(task: string | undefined, conversation: string | null | undefined, deps: Pick<FlowDeps, "cliPost">): Promise<string | null> {
  const row = task ? await deps.cliPost("/cli/work/get", { short_id: task }).catch(() => null) : null;
  const t = String(row?.title ?? "").trim();
  if (t) return t.slice(0, 120);
  return conversation ? sessionTitleOf(conversation, deps) : null;
}

/** The sessions these commits' Codecast-Session trailers name, the first to write first; `commits` come newest first. */
export const writersOf = (commits: UnpushedCommit[]): string[] => [...new Set([...commits].reverse().flatMap((c) => c.session ?? []))];

/** The sessions that wrote a branch, read from the commit its run starts from against origin's default branch as it is now. */
export async function branchSessions(top: string, branch: string): Promise<string[]> {
  const { branchStart, defaultBranchTip } = await import("./workflow/originBranch.js");
  const [start, upstream] = [await branchStart(top, branch), await defaultBranchTip(top)];
  return start && upstream ? writersOf(await unpushedCommits(top, start, upstream)) : [];
}

/** The sessions a change was written in, the commits it carries from the checkout included: those ship under its task too. */
export async function sessionsOfChange(top: string, of: { branch?: string; preview?: { session: string; unpushed?: UnpushedCommit[] } | null; pass?: { groups: Array<{ session?: { id: string | null } | null }>; unpushed?: UnpushedCommit[] } | null }): Promise<string[]> {
  if (of.branch) return branchSessions(top, of.branch).catch(() => []);
  const wrote = of.preview ? [of.preview.session] : of.pass?.groups.flatMap((g) => g.session?.id ?? []) ?? [];
  return [...new Set([...wrote, ...writersOf(of.preview?.unpushed ?? of.pass?.unpushed ?? [])])];
}

const ORIGINS_NAMED = 8;

/**
 * The description of a task the flow makes for a change: the flow, the sessions it was written in (`inOrder` when the first
 * named is the first that wrote it) and its summary. The task is filed under whoever's account ran the flow,
 * which says nothing about who asked for the work, and a lead once dropped a feature a person had asked for because
 * its task did not say so (ct-118709).
 */
export function changeTaskDescription(flow: { label: string; slug: string }, sessions: string[], inOrder = false, summary?: string): string {
  const run = `A change run through the ${flow.label} flow (${flow.slug}).`;
  const said = summary?.trim() ? `\n\n${summary.trim()}` : "";
  if (!sessions.length) return run + said;
  const more = sessions.length - ORIGINS_NAMED;
  const named = `${sessions.slice(0, ORIGINS_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  const where = sessions.length === 1 ? "that session" : inOrder ? "those sessions, the first one first" : "those sessions";
  return `${run}\n\nWritten in ${named}. What was asked for, and by whom, is in ${where}: read it before changing what this delivers.${said}`;
}

/** What `cast workflow run` is told about its spawner. Its own process cannot tell a subagent asked, so a run nobody's
 *  session asked for (asker false) names the session given with --session, else none: never the subagent's parent. */
export function spawnerArgs(asker: string | false | undefined, session: string | boolean | undefined): string[] {
  if (asker !== false) return [];
  return typeof session === "string" ? ["--spawner", session] : ["--no-subject"];
}

/**
 * The run's subject when the change is named (a task, branch or pull request): `asker`, the session that started the
 * run (named with --session, else the one this runs in), so it hears what each stage finds (flows.md FL4). With no
 * asker (a plain shell, a run started over ssh on another machine), the session the task's change came from
 * (`change_session` on /cli/work/get). None when there is neither, or when `asker` is false: a subagent asked, or
 * --no-subject said so, and the task's session is not adopted in its place.
 */
export async function callingSubject(deps: Pick<FlowDeps, "cliPost">, asker: string | undefined | false, task?: string): Promise<{ session: string; conversation: string } | undefined> {
  if (asker === false) return undefined;
  const row = asker ? await sessionRowOf(asker, deps) : null;
  if (row?.id) return { session: String(row.id).slice(0, 7), conversation: String(row.id) };
  const made = task ? (await deps.cliPost("/cli/work/get", { short_id: task }).catch(() => null))?.change_session : null;
  return made?.conversation_id ? { session: String(made.short_id), conversation: String(made.conversation_id) } : undefined;
}

/**
 * What a run on a task named alone works on: the branch an earlier run of the task left in `top` (named for the run's
 * worktree, or a line's), else the calling session's own edits, else the branch the task's work is already committed
 * on (committedTaskBranch: tied to the task by its commits or its name), else nothing it can run on. A branch an earlier run froze from the calling session's edits
 * is that session's change as it was: while the session still holds edits of its own here (`hasOwnEdits`), those are
 * frozen onto it again, so the edits it made since are not left out. `changeBranch` is the branch the task's one open change is
 * on, by its record. `found` says how a committed branch was found.
 */
export async function taskChange(top: string, worktree: string, task: string, callingSession: string | undefined, hasOwnEdits: (session: string) => Promise<boolean>, changeBranch?: string | null): Promise<{ branch: string; found?: string } | { session: string } | { several: string[] } | null> {
  const known = [...(changeBranch ? [changeBranch] : []), `codecast/${worktree}`, `line-${task}`, `codecast/line-${task}`].find((b) => spawnSync("git", ["-C", top, "rev-parse", "--verify", "--quiet", b]).status === 0);
  if (known && (known === `codecast/${worktree}` || (known === changeBranch && runNameOfBranch(known))) && callingSession && (await hasOwnEdits(callingSession))) return { session: callingSession };
  if (known) return { branch: known };
  if (callingSession && (await hasOwnEdits(callingSession))) return { session: callingSession };
  const committed = await committedTaskBranch(top, task);
  if (committed) return committed;
  return callingSession ? { session: callingSession } : null;
}

/**
 * The local branch a task's work is already committed on: one whose own commits ahead of upstream name the task, or
 * whose name carries the task's id while it holds commits of its own: the checkout's own branch, else the one such
 * branch. Several, none of them the checkout's, are `several`, never a guess: the newest was another worker's backup
 * branch naming the same task, and five runs started on it were cancelled (ct-114124). A commit upstream already holds under another sha (a rebase landing) is not the branch's own, so work that
 * landed is never shipped again. A branch nothing ties to the task is never taken. Workers that committed their work
 * had to pass it with --branch by hand (ct-112973).
 */
export async function committedTaskBranch(top: string, task: string): Promise<{ branch: string; found: string } | { several: string[] } | null> {
  const run = (...args: string[]) => { const r = spawnSync("git", ["-C", top, ...args], { encoding: "utf-8" }); return r.status === 0 ? String(r.stdout).trim() : ""; };
  const { upstreamRef } = await import("./land/shipCheckout.js");
  const upstream = await upstreamRef(top).catch(() => null);
  if (!upstream) return null;
  const upstreamBranch = upstream.replace(/^[^/]+\//, "");
  const id = task.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = new RegExp(`(^|[^0-9a-z-])${id}([^0-9]|$)`, "i");
  const grep = `--grep=(^|[^0-9a-z-])${id}([^0-9]|$)`;
  // Candidates by sha first (cheap), each then checked by patch-id against upstream (--cherry-pick).
  const branches = run("for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads").split("\n").filter((b) => b && b !== upstreamBranch);
  const naming = run("log", "--branches", "--not", upstream, "-E", grep, "--format=%H", "-n", "20").split("\n").filter(Boolean);
  const holding = new Set(naming.flatMap((sha) => run("for-each-ref", "--contains", sha, "--format=%(refname:short)", "refs/heads").split("\n")));
  const own = (branch: string, ...filter: string[]) => run("log", "--cherry-pick", "--right-only", "--no-merges", "-E", ...filter, "--format=%H", "-n", "1", `${upstream}...${branch}`);
  const taken = branches.filter((b) => (holding.has(b) && own(b, grep)) || (names.test(b) && own(b)));
  const here = run("symbolic-ref", "--quiet", "--short", "HEAD");
  if (taken.length > 1 && !taken.includes(here)) return { several: taken };
  const branch = taken.includes(here) ? here : taken[0];
  if (!branch) return null;
  return { branch, found: names.test(branch) && !holding.has(branch) ? `its name carries ${task}` : `its commits ahead of ${upstream} name ${task}` };
}

/** The task a session is bound to (its task pulse, written by `cast task start`), while that task is still open. */
export async function boundOpenTask(agentSession: string | undefined, deps: Pick<FlowDeps, "cliPost">): Promise<string | undefined> {
  const { readTaskPulseFor } = await import("./taskPulse.js");
  const bound = readTaskPulseFor(agentSession)?.task;
  if (!bound) return undefined;
  const row = await deps.cliPost("/cli/work/get", { short_id: bound }).catch(() => null);
  return row && row.status !== "done" && row.status !== "dropped" ? bound : undefined;
}

/**
 * The task a `cast flow run` made for a change whose start then failed (its worktree could not be made, its run did
 * not start), kept on this machine by the change's subject, so the retry runs on that task rather than filing another:
 * one busy night left four empty copies of one change's task (ct-111636). The same task also names the same branch
 * and worktree, so the retry takes over what the failed start left. Forgotten once a run starts.
 */
export const pendingStart = {
  file(top: string, flow: string, subject: string): string {
    const key = createHash("sha256").update(JSON.stringify([top, flow, subject])).digest("hex").slice(0, 32);
    return path.join(defaultConfigDir(), "flow-starts", `${key}.json`);
  },
  remember(file: string, task: string): void {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ task, at: new Date().toISOString() }));
    } catch {}
  },
  forget(file: string): void {
    try { fs.rmSync(file, { force: true }); } catch {}
  },
  /** The task an earlier failed start made, while it is still open; a record of a closed one is forgotten, unless `keep` (a dry run). */
  async open(file: string, deps: Pick<FlowDeps, "cliPost">, keep = false): Promise<string | undefined> {
    let task: string | undefined;
    try { task = JSON.parse(fs.readFileSync(file, "utf8")).task; } catch { return undefined; }
    if (typeof task !== "string" || !task) return undefined;
    const row = await deps.cliPost("/cli/work/get", { short_id: task }).catch(() => null);
    if (row && row.status !== "done" && row.status !== "dropped") return task;
    if (!keep) pendingStart.forget(file);
    return undefined;
  },
};
