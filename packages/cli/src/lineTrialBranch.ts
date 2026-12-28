// A trial run proves against the code it means to change. The line names a
// task's worktree, branch and run directory after the graph and the task
// (runner.ts runSlug), so a later run on the same problem would land on the
// earlier run's branch, which already carries that run's fix: red passes and
// prove loops. Before a trial run starts, the earlier run's worktree, branch
// and run directory are set aside under a dated name (nothing is deleted:
// work it left uncommitted is committed onto the set-aside branch), and a new
// branch starts from origin/main. Its worktree is made before the first
// station that uses it (runWorktree.ts usesRunTree), not here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "./proc.js";
import { procCwds } from "./processCwds.js";
import { stopWatchersIn } from "./check.js";
import { lineRunDir, runSlug } from "./workflow/runner.js";
import { requireOwnCheckout } from "./worktreeLegacy.js";
import type { WorkflowGraph } from "./workflow/types.js";

export type FreshBranch = { slug: string; branch: string; base: string; set_aside: string | null };

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): { ok: boolean; out: string; err: string } {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

/** The worktree that has `branch` checked out, if any. */
export function worktreeOf(repo: string, branch: string): string | null {
  let at: string | null = null;
  for (const line of git(repo, ["worktree", "list", "--porcelain"]).out.split("\n")) {
    if (line.startsWith("worktree ")) at = line.slice(9);
    else if (line === `branch refs/heads/${branch}` && at) return at;
  }
  return null;
}

/** The processes working inside `tree`: every one whose current directory is in it. */
export function processesIn(tree: string): Array<{ pid: number; command: string }> {
  const inside = (pid: number, cwd: string) => pid !== process.pid && (cwd === tree || cwd.startsWith(`${tree}/`));
  const read = procCwds();
  if (read) return read.filter((p) => inside(p.pid, p.cwd)).map(({ pid, command }) => ({ pid, command }));
  const r = spawnSync("lsof", ["-a", "-d", "cwd", "-F", "pcn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, env: process.env });
  const out = r.stdout ?? "";
  // No lsof, one killed partway, or one that read nothing (it always lists this process): an unread tree is never taken
  // as empty.
  const failed = r.error ? r.error.message : r.signal ? `was killed by ${r.signal}` : out.trim() ? null : "printed nothing";
  if (failed) throw new Error(`Could not read which processes sit in ${tree} (lsof ${failed})`);
  const found: Array<{ pid: number; command: string }> = [];
  let pid = 0;
  let command = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) { pid = Number(line.slice(1)); command = ""; }
    else if (line.startsWith("c")) command = line.slice(1);
    else if (line.startsWith("n") && inside(pid, line.slice(1))) found.push({ pid, command });
  }
  return found;
}

/** The session id an agent's command line was started or resumed with. */
function sessionIdIn(args: string): string | null {
  const m = args.match(/(?:--session-id|--resume|\bresume)[ =]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return m ? m[1].toLowerCase() : null;
}

/**
 * The agent session each of `pids` works for: its own, or the nearest
 * ancestor's that names one, since a shell or a tool an agent ran carries no
 * session id of its own. `self` when the process is the agent. Processes no
 * agent started are left out.
 */
export function ownersOf(pids: number[], psOut?: string): Map<number, { session: string; self: boolean }> {
  const out = psOut ?? (spawnSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).stdout ?? "");
  const table = new Map<number, { ppid: number; args: string }>();
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), args: m[3] });
  }
  const owners = new Map<number, { session: string; self: boolean }>();
  for (const pid of pids) {
    for (let at = pid, hops = 0; at > 1 && hops < 32; hops++) {
      const row = table.get(at);
      if (!row) break;
      const session = sessionIdIn(row.args);
      if (session) {
        owners.set(pid, { session, self: at === pid });
        break;
      }
      at = row.ppid;
    }
  }
  return owners;
}

/** Codecast's view of the sessions found working in a worktree, and the way to stop one. */
export type RunHands = {
  /** The named sessions that are live, and whether each is working now. */
  live(sessionIds: string[]): Promise<Array<{ id: string; working: boolean }>>;
  stop(id: string): Promise<void>;
  /** The conversations of the sessions that worked on a task; throws when they cannot be read. */
  taskSessions?(task: string): Promise<string[]>;
};

export function runHandsVia(post: (route: string, body: Record<string, unknown>) => Promise<any>): RunHands {
  return {
    live: async (sessionIds) => sessionIds.length
      ? (((await post("/cli/inbox", { session_ids: sessionIds, show_all: true }))?.sessions ?? []) as any[])
        .filter((r) => r.is_live && !r.is_killed)
        .map((r) => ({ id: String(r.id), working: r.work_state === "working" }))
      : [],
    stop: async (id) => { await post("/cli/sessions/kill", { session: id }); },
    taskSessions: async (task) => {
      const row = await post("/cli/work/get", { short_id: task });
      if (!row) throw new Error(`${task} could not be read`);
      return [...new Set([...(row.conversation_ids ?? []), ...(row.sessions ?? []).map((s: any) => s.conversation_id), row.change_session?.conversation_id].filter(Boolean).map(String))];
    },
  };
}

/** The processes in `tree` and the live sessions they work for, reading only; throws while one of those sessions is working. */
export async function treeAtWork(tree: string, hands?: RunHands) {
  const busy = processesIn(tree);
  if (!busy.length) return { busy, owners: new Map() as ReturnType<typeof ownersOf>, live: [] };
  const owners = ownersOf(busy.map((p) => p.pid));
  const live = hands ? await hands.live([...new Set([...owners.values()].map((o) => o.session))]) : [];
  const working = live.filter((h) => h.working);
  if (working.length) throw new Error(`${tree} has a session still working in it (${working.map((h) => h.id.slice(0, 7)).join(", ")}). Let it finish or kill it, then start the run again.`);
  return { busy, owners, live };
}

/**
 * Nothing may still be at work in an earlier run's worktree when it is set
 * aside. A hand left there keeps writing to the path, and a worktree rebuilt
 * under it on the fresh branch is where its next commit, or its repair of a
 * branch it finds reset, lands: a build hand settled while it worked put its
 * fix back onto the "fresh" branch with `git reset --keep`, and the next run
 * proved against it (ct-60298). Each process in the tree is put to the
 * agent session it works for, its own or the one that started it (a shell, a
 * tool call). A session that is working refuses the fresh run. One that has
 * settled is done with the tree: an agent working in the tree itself is the
 * earlier run's leftover hand and is stopped; one that only left processes
 * there keeps its session and loses those (a find the box's tips session ran
 * in ct-60857's worktree outlived its tool call's timeout by an hour and
 * refused the next run). So are the tree's typecheck watchers (`cast check`),
 * which outlive the hands that asked for them. Anything still running in the
 * tree after that refuses too.
 */
export async function clearTree(tree: string, hands?: RunHands, waitMs = 15_000): Promise<void> {
  const { owners, live, ...found } = await treeAtWork(tree, hands);
  let { busy } = found;
  if (!busy.length) return;
  let left = 0;
  for (const h of live) {
    const its = busy.filter((p) => owners.get(p.pid)?.session === h.id);
    if (its.some((p) => owners.get(p.pid)!.self)) await hands!.stop(h.id);
    else for (const p of its) {
      try { process.kill(p.pid, "SIGTERM"); left++; } catch {}
    }
  }
  const watchers = stopWatchersIn(tree);
  for (const until = Date.now() + (live.length || left || watchers.length ? waitMs : 0); ; busy = processesIn(tree)) {
    if (!busy.length) return;
    if (Date.now() >= until) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const who = busy.slice(0, 5).map((p) => `${p.command || "?"} ${p.pid}`).join(", ");
  throw new Error(`${tree} is still in use by ${busy.length} process${busy.length === 1 ? "" : "es"} (${who}). Stop ${busy.length === 1 ? "it" : "them"}, then start the run again.`);
}

/**
 * A commit on `parent` of everything `git add -A` would commit in `tree`, or `parent` when that is nothing. It is staged in
 * a copy of the tree's own index, so a file somebody staged past an ignore rule is in it, and the tree and its index stay
 * as they are.
 */
function commitOfAll(tree: string, parent: string, message: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-left-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
  const need = (args: string[]) => {
    const r = git(tree, args, env);
    if (!r.ok) throw new Error(`What ${tree} holds uncommitted could not be kept (git ${args[0]}: ${r.err}), so nothing in it was changed`);
    return r.out;
  };
  try {
    const own = path.resolve(tree, need(["rev-parse", "--git-dir"]), "index");
    if (fs.existsSync(own)) fs.copyFileSync(own, env.GIT_INDEX_FILE);
    need(["add", "-A"]);
    const all = need(["write-tree"]);
    return all === need(["rev-parse", `${parent}^{tree}`]) ? parent : need(["commit-tree", all, "-p", parent, "-m", message]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Take `branch` out of its worktree, keeping everything on it: work left
 * uncommitted there is committed first, then the line's own worktree is
 * released (one made by hand elsewhere stays, detached). Whether there was a
 * worktree, and whether it held uncommitted work. Refused while anything still
 * works in the worktree (clearTree), and when the worktree may not be
 * released, before anything of it changes: one on the never-touch list had
 * 2,442 files somebody saved there committed and was only then refused
 * (ct-119251). The commit is made off the worktree's own index, so a release
 * that fails partway puts the branch back and leaves the worktree as it was.
 * `mayCommit` throws when what is left there is not this run's to commit.
 */
export async function freeBranch(repo: string, slug: string, branch: string, task: string, hands?: RunHands, mayCommit?: () => Promise<void>): Promise<{ committed: boolean } | null> {
  const tree = worktreeOf(repo, branch);
  if (!tree) return null;
  requireOwnCheckout(tree, slug);
  const recorded = fs.existsSync(path.join(repo, ".codecast", "workspaces", slug));
  const { releaseKeepReason } = await import("./worktreeGc.js");
  const { heldReason } = await import("./workspace/treePolicy.js");
  const kept = recorded ? await releaseKeepReason(repo, tree) : heldReason(tree);
  if (kept) throw new Error((await import("./workflow/freezeChecks.js")).keptWords(tree, branch, kept));
  await clearTree(tree, hands);
  await mayCommit?.(); // asked once nothing writes there any more
  const was = git(repo, ["rev-parse", `refs/heads/${branch}`]).out;
  const tip = commitOfAll(tree, was, `Left uncommitted by an earlier run on ${task}`);
  const committed = tip !== was;
  const move = (to: string, from: string) => {
    const moved = git(repo, ["update-ref", `refs/heads/${branch}`, to, from]);
    if (!moved.ok) throw new Error(`Could not move ${branch} from ${from.slice(0, 10)} to ${to.slice(0, 10)}: ${moved.err}`);
  };
  if (committed) move(tip, was);
  try {
    if (recorded) await (await import("./workspace/lifecycle.js")).releaseWorkspace(repo, slug);
    else {
      // A worktree made by hand elsewhere stays where it is, off the branch, its index at the commit just made.
      const off = git(tree, ["switch", "-q", "--detach"]);
      if (!off.ok) throw new Error(`Could not take ${tree} off ${branch}: ${off.err}`);
      if (committed) git(tree, ["reset", "-q"]);
    }
  } catch (err) {
    // Files already gone to the trash are on the branch alone, so it keeps them.
    if (committed && fs.existsSync(tree)) move(was, tip);
    throw err;
  }
  return { committed };
}

/**
 * Release the worktree of an ended run on a closed problem (`cast line trial
 * sweep`): the branch `codecast/<slug>` stays with all its work. Null when no
 * worktree holds the branch; `dry` only says what it would do.
 */
export async function releaseRunWorktree(cwd: string, graph: Pick<WorkflowGraph, "name">, task: string, dry = false, hands?: RunHands): Promise<{ slug: string; committed: boolean } | null> {
  const repo = git(cwd, ["rev-parse", "--show-toplevel"]).out;
  if (!repo) return null;
  const slug = runSlug(graph as WorkflowGraph, { task_id: task }, "run");
  const branch = `codecast/${slug}`;
  const tree = worktreeOf(repo, branch);
  if (!tree) return null;
  if (dry) return { slug, committed: !!git(tree, ["--no-optional-locks", "status", "--porcelain"]).out };
  const freed = await freeBranch(repo, slug, branch, task, hands);
  return freed ? { slug, ...freed } : null;
}

/** Set the earlier run's branch aside and start `codecast/<slug>` again from origin/main. */
export async function freshRunBranch(cwd: string, graph: Pick<WorkflowGraph, "name">, task: string, now = new Date(), hands?: RunHands): Promise<FreshBranch> {
  const repo = git(cwd, ["rev-parse", "--show-toplevel"]).out;
  if (!repo) throw new Error(`${cwd} is not in a git repository`);
  const slug = runSlug(graph as WorkflowGraph, { task_id: task }, "run");
  const branch = `codecast/${slug}`;
  git(repo, ["fetch", "-q", "origin", "main"]);
  const base = git(repo, ["rev-parse", "--verify", "-q", "origin/main"]).ok ? "origin/main" : "main";
  let setAside: string | null = null;

  if (git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).ok) {
    const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
    setAside = `${slug}-before-${stamp}`;
    await freeBranch(repo, slug, branch, task, hands);
    const moved = git(repo, ["branch", "-m", branch, `codecast/${setAside}`]);
    if (!moved.ok) throw new Error(`Could not set ${branch} aside as codecast/${setAside}${moved.err ? `: ${moved.err}` : ""}`);
    const runDir = lineRunDir(repo, slug);
    if (fs.existsSync(runDir)) fs.renameSync(runDir, lineRunDir(repo, setAside));
  }
  // A workspace of this name that holds no branch any more (one that broke while it was built) would
  // be taken for the new branch's tree (ct-59568): it goes first.
  if (fs.existsSync(path.join(repo, ".codecast", "workspaces", slug))) {
    const { releaseWorkspace } = await import("./workspace/lifecycle.js");
    await releaseWorkspace(repo, slug);
  }
  // Only the branch. A run can wait days at Queue before Build, and a 3.4 GB tree per waiting run filled the
  // Union line hosts' disks (Nov 20 and Nov 23): the runner makes it before the first station that uses it.
  const made = git(repo, ["branch", "--no-track", branch, base]);
  if (!made.ok) throw new Error(`Could not start ${branch} from ${base}${made.err ? `: ${made.err}` : ""}`);
  return { slug, branch, base, set_aside: setAside };
}
