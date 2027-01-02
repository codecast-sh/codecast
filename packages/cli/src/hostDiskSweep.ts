/**
 * A cloud host keeps its own disk: what sessions leave behind in its checkouts
 * is released once nobody uses it and it holds no work only the host has.
 *
 * Two kinds of leftovers. Codecast worktrees (`<repo>/.codecast/worktrees/*`)
 * whose session ended some way other than the kill path that already releases
 * them (worktreeGc.ts); they go through that same rule, in every checkout: the
 * ones under ~/work and the ones kept where the laptop keeps them (`checkouts`,
 * remoteRepoPath). And the clones moves once landed in beside a busy checkout
 * under ~/work (`<repo>-mv-<batch>`; moves merge into the checkout now): such
 * a clone was seeded from the laptop, so it may go when it is clean, has no
 * stash, and no commit was made in it after it landed. Anything else is kept
 * and logged, for a person to decide.
 *
 * "In use" is the server's roster of live sessions this device runs
 * (cloud:hostSessions); a path any of them sits in is never touched. A session
 * that runs `cast ws acquire` from the main checkout never sits in its worktree,
 * so a worktree is also in use while a live session the workspace recorded
 * (recordWorkspaceSession) runs, or while any process works inside it: a clean
 * one went from under a live session's eval replays twice in one night
 * (jx7cs6z:998, 2026-12-10). A process works inside a tree when its working
 * directory is there or its command line names a path there: Union's Land runs
 * `bun <tree>/.../line.ts` from the change's worktree, and a clean tree of main
 * went from under a push station that way (ct-113015, 2026-12-16). Those are
 * read once as a sweep starts, and a sweep over 80 trees takes minutes, so a
 * tree about to go is asked about again, and one made since the sweep began
 * stays: a session started mid-sweep lost its new worktree 37 seconds after it
 * was made (jx7f43r, 2026-12-21). A line run's
 * worktree is also in use while a live run works in it (`runTreesInUse`), and
 * goes once none does, whatever it holds (worktreeGc.ts). Only worktrees are
 * judged: in any other directory there (Union keeps its tree markers in one),
 * git would answer for the main checkout instead.
 *
 * What the host's never-touch list covers stays whatever it is (workspace/treePolicy.ts). A worktree nobody uses that
 * holds work is kept, unless the host turned archiving on: then one unused for days is recorded and removed
 * (worktreeArchive.ts).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileAsync } from "./proc.js";
import { gitRead } from "./gitRead.js";
import { beyond, remotesNowFetched, type RemotesNow } from "./remoteNow.js";
import { LANDED_REF, MOVE_CLONE_RE } from "./remote/session-move.js";
import { releaseSessionWorktree, type GcVerdict, type RunTreesInUse } from "./worktreeGc.js";
import { heldReason, readTreePolicy } from "./workspace/treePolicy.js";
import { removeAtLowPriority, sayKept, SWEEPING_PREFIX, sweepTrashAtLowPriority, TRASH_GRACE_MS, TRASH_PREFIX, worktreeRoots } from "./workspace/trash.js";

/** Judging a clone never writes its index (GIT_OPTIONAL_LOCKS=0): one that stays is left as it was. */
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } });
  return String(stdout).trim();
}

const isRepo = (dir: string) => fs.existsSync(path.join(dir, ".git"));
/** Whether `p` is a directory now: one listed a moment ago may be gone, since runs and acquires remove worktrees while a sweep reads. */
const isDir = (p: string) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const inUse = (dir: string, paths: readonly string[]) => paths.some((p) => p === dir || p.startsWith(`${dir}/`));

/**
 * Whether a command line names `dir` or a path under it, as an argument or
 * inside one (`--root=<dir>/x`). A tmux server keeps the command line of the
 * client that started it (`new-session -c <dir>`) for as long as it lives, so
 * it names nothing it uses; its panes count by their own working directories.
 */
export function namesPath(cmd: string, dir: string): boolean {
  if (/^(?:\S*\/)?tmux(?:\s|$)/.test(cmd)) return false;
  for (let at = cmd.indexOf(dir); at >= 0; at = cmd.indexOf(dir, at + 1)) {
    const next = cmd.charAt(at + dir.length);
    if (next === "" || next === "/" || /[\s"']/.test(next)) return true;
  }
  return false;
}

/** Why a move clone must stay, or null when it may go. */
export async function moveCloneKeepReason(dir: string): Promise<string | null> {
  if (await git(dir, ["status", "--porcelain"])) return "uncommitted changes";
  if (await git(dir, ["stash", "list"])) return "stashed work";
  if (!(await git(dir, ["rev-parse", "--verify", "--quiet", LANDED_REF]).catch(() => ""))) return "no record of what the move landed";
  // Commits on any branch beyond what the move handed over, or the remotes hold now.
  const own = async (tips: readonly string[]) => Number(await gitRead(dir, ["rev-list", "--count", "--branches", "--stdin"], { input: beyond([], [LANDED_REF, ...tips]) }));
  if (!(await own([]))) return null;
  const allThere = async (now: RemotesNow) => !(await own(now.tips));
  const now = await remotesNowFetched(dir, allThere);
  if ("failed" in now) return `commits made on this host, and ${now.failed}`;
  return (await allThere(now)) ? null : "commits made on this host";
}

export type SweepResult = { released: string[]; kept: Array<{ path: string; reason: string }> };

type SweepOpts = {
  inUsePaths: readonly string[];
  /** Agent session ids live on this device: a workspace one of them acquired stays. */
  liveSessionIds?: ReadonlySet<string>;
  /** Every process's cwd, or null when that cannot be read (then nothing goes on that ground). */
  processCwds?: () => Promise<string[] | null>;
  /** Every process's command line, or null when that cannot be read (likewise). */
  processArgs?: () => Promise<string[] | null>;
  runTreesInUse?: RunTreesInUse;
  /** Reads the live sessions again, for a tree about to go. */
  readLive?: () => Promise<{ inUsePaths: readonly string[]; liveSessionIds: ReadonlySet<string> }>;
  log: (m: string) => void;
};

export async function sweepHostDisk(opts: SweepOpts & { workDir: string; checkouts?: readonly string[] }): Promise<SweepResult> {
  const result: SweepResult = { released: [], kept: [] };
  const startedAt = Date.now();
  // Read once per sweep, and only when a worktree asks.
  let cwds: Promise<string[] | null> | null = null;
  let args: Promise<string[] | null> | null = null;
  const read = opts.processCwds ?? (async () => (await import("./land/scan.js")).readProcessCwds());
  const readArgs = opts.processArgs ?? (async () => (await import("./land/scan.js")).readProcessArgs());
  const { inUsePaths, liveSessionIds } = opts;
  // Who uses `wt` at this moment, asked just before it goes.
  const usedNow = async (repo: string, wt: string): Promise<string | null> => {
    const live = (await opts.readLive?.()) ?? { inUsePaths, liveSessionIds };
    if (inUse(wt, live.inUsePaths)) return "a live session sits in it";
    return workspaceUseReason(repo, wt, { ...opts, ...live, processCwds: () => read().catch(() => null), processArgs: () => readArgs().catch(() => null) }, startedAt);
  };
  opts = { ...opts, processCwds: () => (cwds ??= read().catch(() => null)), processArgs: () => (args ??= readArgs().catch(() => null)) };
  let entries: string[] = [];
  try { entries = fs.readdirSync(opts.workDir); } catch { return result; }
  // Each repository's worktrees roots, once however many of its checkouts are here, and the trash in them before this pass adds its own.
  const trashRoots = new Map<string, string>();
  const trashedBefore = new Set<string>();
  const sweepCheckout = async (dir: string) => {
    for (const root of await worktreeRoots(dir)) {
      try {
        const real = fs.realpathSync(root);
        if (trashRoots.has(real)) continue;
        for (const name of fs.readdirSync(root)) if (name.startsWith(TRASH_PREFIX)) trashedBefore.add(path.join(root, name));
        trashRoots.set(real, root);
      } catch { /* its worktree went meanwhile */ }
    }
    await sweepWorktrees(dir, opts, result, startedAt, usedNow);
  };
  for (const name of entries) {
    const dir = path.join(opts.workDir, name);
    if (!isRepo(dir)) continue;
    if (!MOVE_CLONE_RE.test(name)) {
      await sweepCheckout(dir);
      continue;
    }
    if (inUse(dir, opts.inUsePaths)) continue;
    const held = heldReason(dir);
    if (held) {
      result.kept.push({ path: dir, reason: held });
      continue;
    }
    const reason = await moveCloneKeepReason(dir).catch((err) => `could not inspect it: ${String(err).split("\n")[0]}`)
      ?? await usedNow(dir, dir).catch((err) => `could not tell who uses it now: ${String(err).slice(0, 80)}`);
    if (reason) {
      result.kept.push({ path: dir, reason });
      continue;
    }
    await removeAtLowPriority([dir]);
    if (fs.existsSync(dir)) {
      result.kept.push({ path: dir, reason: "its delete did not finish; the next sweep tries again" });
      continue;
    }
    opts.log(`[DISK] released move clone ${dir}`);
    result.released.push(dir);
  }
  for (const dir of opts.checkouts ?? []) {
    if (path.dirname(dir) !== opts.workDir && isRepo(dir)) await sweepCheckout(dir);
  }
  for (const root of trashRoots.values()) await sweepTrash(root, trashedBefore, opts, result);
  return result;
}

/** Why a worktree is in use, a live session sitting in it included, or null. */
export async function worktreeUse(repo: string, wt: string, opts: SweepOpts, startedAt: number): Promise<string | null> {
  return inUse(wt, opts.inUsePaths) ? "a live session sits in it" : workspaceUseReason(repo, wt, opts, startedAt);
}

/** Why a worktree no live session sits in is still in use, or null. */
async function workspaceUseReason(repo: string, wt: string, opts: SweepOpts, startedAt: number): Promise<string | null> {
  const { listStates } = await import("./workspace/contract.js");
  const state = listStates(repo).find((s) => path.resolve(s.path) === wt);
  // Kept between landings and deploys so neither needs a checkout and install of its own (workflow/landPlace.ts).
  if (state?.purpose?.kind === "land-place") return "a landing's kept place";
  if (state?.purpose?.kind === "deploy-tree") return "a deploy target's kept tree";
  if (state && Date.parse(state.updatedAt) > startedAt) return "set up or changed since the sweep began";
  if (state?.sessions?.some((s) => opts.liveSessionIds?.has(s))) return "a live session acquired it";
  const cwds = await opts.processCwds?.();
  if (cwds === null) return "could not read which processes sit in it";
  if (cwds && inUse(wt, cwds)) return "a running process sits in it";
  const args = await opts.processArgs?.();
  if (args === null) return "could not read which processes name it";
  if (args?.some((cmd) => namesPath(cmd, wt))) return "a running process names a path in it";
  return null;
}

async function sweepWorktrees(repo: string, opts: SweepOpts, result: SweepResult, startedAt: number, usedNow: (repo: string, wt: string) => Promise<string | null>): Promise<void> {
  const root = path.join(repo, ".codecast", "worktrees");
  let names: string[] = [];
  try { names = fs.readdirSync(root); } catch { return; }
  for (const name of names) {
    if (name.startsWith(TRASH_PREFIX)) continue;
    const wt = path.join(root, name);
    if (!isDir(wt) || !isRepo(wt) || inUse(wt, opts.inUsePaths)) continue;
    const using = await workspaceUseReason(repo, wt, opts, startedAt).catch((err) => `could not tell who uses it: ${String(err).slice(0, 80)}`);
    if (using) {
      result.kept.push({ path: wt, reason: using });
      continue;
    }
    if (archiving()) await archiveNested(wt, opts, result, startedAt, usedNow);
    let verdict: GcVerdict = await releaseSessionWorktree(wt, opts.log, undefined, opts.runTreesInUse, () => usedNow(repo, wt)).catch((err) => ({ action: "kept" as const, name, path: wt, reason: String(err).slice(0, 120) }));
    // What only its leftovers keep is recorded and removed on a host that turned that on (worktreeArchive.ts).
    const on = verdict.action === "kept" && verdict.holdsWork ? archiving() : null;
    if (on && verdict.action === "kept") {
      const { archiveWorktree } = await import("./worktreeArchive.js");
      verdict = await archiveWorktree({ repoRoot: repo, name, tree: wt, reason: verdict.reason, idleMs: on.idleMs, usedNow: () => usedNow(repo, wt), log: opts.log });
    }
    if (verdict.action === "released") result.released.push(wt);
    else if (verdict.action === "kept") result.kept.push({ path: wt, reason: verdict.reason });
  }
}

/** How long a tree must be unused before this host archives it, or null while it archives none. Asked per tree: a switch flipped mid-sweep counts at once. */
function archiving(): { idleMs: number } | null {
  const policy = readTreePolicy();
  return "unreadable" in policy || !policy.archive.on ? null : { idleMs: policy.archive.idleDays * 86_400_000 };
}

/**
 * Archive the unused worktrees inside `parent`, itself an unused worktree: a flow run started from a session's tree
 * makes its own there, and nothing ever released it, or then the tree around it. They are always recorded, so what
 * they held can be brought back after the tree around them is gone.
 */
async function archiveNested(parent: string, opts: SweepOpts, result: SweepResult, startedAt: number, usedNow: (repo: string, wt: string) => Promise<string | null>): Promise<void> {
  const root = path.join(parent, ".codecast", "worktrees");
  let names: string[] = [];
  try { names = fs.readdirSync(root); } catch { return; }
  for (const name of names) {
    const wt = path.join(root, name);
    if (name.startsWith(TRASH_PREFIX) || !isDir(wt) || !isRepo(wt)) continue;
    const live = await opts.runTreesInUse?.(parent).catch(() => null);
    const using = opts.runTreesInUse && !live ? "cannot tell whether a live run works in it"
      : live?.has(name) ? "a live run works in it"
      : await worktreeUse(parent, wt, opts, startedAt).catch((err) => `could not tell who uses it: ${String(err).slice(0, 80)}`);
    const on = archiving();
    if (using || !on) {
      result.kept.push({ path: wt, reason: using ?? "archiving was turned off" });
      continue;
    }
    await archiveNested(wt, opts, result, startedAt, usedNow);
    const { archiveWorktree } = await import("./worktreeArchive.js");
    const verdict = await archiveWorktree({ repoRoot: parent, name, tree: wt, reason: `a worktree inside ${path.basename(parent)}`, idleMs: on.idleMs, usedNow: () => usedNow(parent, wt), log: opts.log });
    if (verdict.action === "released") result.released.push(wt);
    else if (verdict.action === "kept") result.kept.push({ path: wt, reason: verdict.reason });
  }
}

/** Delete the due trash in one worktrees root. A tree this pass released sits there while its background delete runs: it counts as released, never also as kept. */
async function sweepTrash(root: string, trashedBefore: ReadonlySet<string>, opts: SweepOpts, result: SweepResult): Promise<void> {
  const trash = await sweepTrashAtLowPriority(root);
  if (trash.swept.length) opts.log(`[DISK] deleted ${trash.swept.length} destroyed worktree(s) in ${root}`);
  result.released.push(...trash.swept);
  for (const h of trash.held) sayKept(h.path, opts.log);
  result.kept.push(...trash.held);
  for (const p of trash.waiting) if (trashedBefore.has(p)) result.kept.push({ path: p, reason: "another delete is running on this disk; a later sweep deletes it" });
  for (const p of trash.young) {
    if (path.basename(p).startsWith(SWEEPING_PREFIX)) result.kept.push({ path: p, reason: "an earlier sweep is deleting it" });
    else if (trashedBefore.has(p)) result.kept.push({ path: p, reason: `destroyed under ${TRASH_GRACE_MS / 60_000} min ago` });
  }
}
