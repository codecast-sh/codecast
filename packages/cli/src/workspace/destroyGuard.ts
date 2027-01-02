/**
 * What `cast ws destroy` checks before a tree goes, and checks again just before its trash is deleted (ct-116878).
 *
 * A tree is refused while it holds work only it has: uncommitted or untracked files, commits on no remote, a worktree
 * nested inside it, or a process with its working directory or an open file in it (a search passing through does not
 * count: readTreeProcesses). Until this, destroy refused only
 * while a live run used the tree, and deleted it five minutes later whatever it held; on one Union line host 74 idle
 * trees held commits on no origin branch (pl1327-b, Dec 22). `--force` removes it anyway and says what is lost.
 *
 * "On a remote" means reachable, after a fetch of every remote, from a ref the remote has right now: a branch, or one of
 * its `refs/backup/*` refs (where a session parks commits it cannot push to a branch), fetched here under BACKUP_REFS.
 * The refs on disk are no proof, since nothing prunes them (remoteNow.ts). A fetch that fails refuses, and so does a
 * remote that does not answer. A commit checked out in another worktree is held there and counts as kept: a fresh tree
 * cut from a checkout that is ahead of origin holds that checkout's commits.
 *
 * Squash merges: a change lands on main as a new commit (the PR path squash-merges, the direct path rebases onto main
 * and pushes the rebased commits), so the branch's own commits are never on a remote once it has landed. When merging
 * the tree's HEAD into origin's default branch leaves that branch's tree unchanged, everything the commits hold is
 * already on main, and they count as pushed; the output says so. The worktree GC judges content the same way
 * (worktreeGc.ts contentAlreadyInBase).
 *
 * Ignored files outside node_modules and build output are named in a warning, never refused: a changed `.env`, say.
 * One identical to the main checkout's copy (workspace.toml `copy`) is left out.
 *
 * The delayed delete: destroy renames the tree into a trash sibling (trash.ts) and the bytes go after TRASH_GRACE_MS.
 * The tree's own git directory moves inside the trash with it (takeGitDirInto), so the trash is still a checkout git
 * can answer for while git's list, and the branch it held, no longer name it. The same checks run there as the tree
 * is trashed (its HEAD pinned to its commit, so a branch deleted afterwards changes nothing), and what they saw is
 * kept in the trash's mark. The sweep runs them again before it deletes (reapDestroyed): new work in the tree (a
 * commit, a file written or changed, a nested tree, a process) puts the tree back and tells whoever asked; a hold that
 * went away does not, and a check that cannot answer then leaves the trash for a later sweep.
 *
 * A check that cannot answer (git fails, the processes cannot be read) is a reason to keep the tree. Nothing here
 * walks node_modules: git skips ignored directories, and processes are read from /proc or lsof, never by path.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileAsync, execFileSync } from "../proc.js";
import { fetchRemote, gitCommonDir, waitAtMost } from "../gitFetch.js";
import { gitRead } from "../gitRead.js";
import { beyond, blockedBranches, remotesNow, type RemotesNow } from "../remoteNow.js";
import { planPrune } from "./goneNames.js";
import { fetchHold, knownNotForRecords, noteHoldSeen } from "./ownReservation.js";
import { procReading } from "../processCwds.js";
import { listWorktrees, otherHeads } from "./acquireLeftovers.js";
import { betweenDeletes, destroyMarkOf, removeUnderSweepLock, TRASH_PREFIX, trashHeld, WORKTREES_DIR } from "./trash.js";
import { heldReason } from "./treePolicy.js";
import { branchTaken, moveDir, placeGitDir } from "./gitDirPlace.js";

/** Where each remote's `refs/backup/*` is fetched to: `<BACKUP_REFS><remote>/<rest>`. */
export const BACKUP_REFS = "refs/codecast/remote-backup/";

export type HoldKind = "uncommitted" | "unpushed" | "nested" | "process" | "unchecked";
/** One reason to keep a tree. `key` names a check that could not answer, so the recheck can tell a new one. */
export type Hold = { kind: HoldKind; line: string; key: string };
/** What the checks saw, by what moves with the tree: the recheck compares it to tell new work from holds that went away. */
export type TreeSeen = {
  /** HEAD's commit; "" when unborn or not a checkout. */
  head: string;
  /** Each uncommitted or untracked file and each relevant ignored file, with its mtime and size.
   * Legacy file snapshots omitted ignored files identical to main; filesVersion 2 records them too. */
  files: Record<string, string>;
  nested: string[];
  pids: number[];
  /** Keys of the checks that could not answer. */
  unchecked: string[];
};
export type TreeJudgment = { holds: Hold[]; warnings: string[]; notes: string[]; seen: TreeSeen };

export type TreeProcess = { pid: number; command: string };
export type ReadProcesses = (roots: readonly string[]) => Promise<TreeProcess[] | null>;

export type JudgeOptions = {
  /** Where a trashed tree stood: git's list of worktrees still names nested ones there. */
  formerPath?: string;
  /** The workspace's shared directories (workspace.toml `share`): symlinks of codecast's own, never work. */
  shared?: readonly string[];
  processes?: ReadProcesses;
  /** The fetch to judge commits after (fetchOnce); by default a fetch of its own. */
  fetch?: () => Promise<string | null>;
  /** Skip the commits-on-a-remote check (the recheck: a HEAD that has not moved holds no commit it was not judged on). */
  noRemote?: boolean;
  /** Read a legacy file snapshot using its original ignored-file comparison. */
  legacyIgnoredFiles?: boolean;
};

const SHOWN = 3;

/** How long one remote may take to answer. One that does not refuses the destroy. */
const FETCH_LIMIT_MS = 120_000;

/** Where a tree keeps other checkouts: codecast's worktrees, Claude Code's and Conductor's. Each folder there is one. */
export const NESTED_TREE_ROOTS: readonly string[] = [WORKTREES_DIR, ".claude/worktrees", ".conductor"];

function gitEnv(): NodeJS.ProcessEnv {
  // GIT_OPTIONAL_LOCKS=0: judging a tree never writes its index; a hook's GIT_DIR would point every call elsewhere.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_PREFIX"]) delete env[k];
  return env;
}

async function git(cwd: string, args: string[], timeout = 60_000): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout, maxBuffer: 64 * 1024 * 1024, env: gitEnv() });
  return String(stdout);
}

function why(err: unknown): string {
  const e = err as { stderr?: unknown; message?: string; killed?: boolean };
  if (e?.killed) return "timed out";
  const lines = String(e?.stderr ?? e?.message ?? err).trim().split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => /^(fatal|error):/.test(l)) ?? lines.at(-1) ?? "failed").slice(0, 160);
}

const realOr = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listed = (items: readonly string[]) => items.length <= SHOWN ? items.join(", ") : `${items.slice(0, SHOWN).join(", ")} and ${items.length - SHOWN} more`;
const statKey = (file: string) => { try { const s = fs.lstatSync(file); return `${Math.round(s.mtimeMs)}:${s.size}`; } catch { return "gone"; } };

// ---------------------------------------------------------------------------
// remotes
// ---------------------------------------------------------------------------

/** Fetch every remote of `repoRoot`, its `refs/backup/*` included; null when each answered, else what failed. Every
 *  call fetches: a person who just pushed and asks again must be judged on the remote as it is now. Origin is not
 *  fetched while the repository is held, nor before the names of its deleted branches are saved after a hold
 *  (goneNames.ts): either is a failure, so the tree is refused as unchecked. `limitMs`: set by tests. */
export async function fetchRemotes(repoRoot: string, opts: { limitMs?: number; log?: (line: string) => void } = {}): Promise<string | null> {
  const limitMs = opts.limitMs ?? FETCH_LIMIT_MS;
  let remotes: string[];
  try {
    remotes = (await git(repoRoot, ["remote"])).split("\n").map((r) => r.trim()).filter(Boolean);
  } catch (err) {
    return `git could not list the remotes (${why(err)})`;
  }
  const failed: string[] = [];
  const unfetched: string[] = [];
  for (const remote of remotes) {
    let plan: Awaited<ReturnType<typeof planPrune>> | null = null;
    if (remote === "origin") {
      const common = (await gitCommonDir(repoRoot, gitEnv())) ?? path.join(repoRoot, ".git");
      const hold = await fetchHold(repoRoot, common);
      // A person asked for this one, so a reservation that was never read does not stop it.
      if (hold && hold.kind !== "unknown") {
        noteHoldSeen(hold.kind, common);
        unfetched.push("origin was not fetched, because this repository is held");
        continue;
      }
      // After a hold, the names of origin's deleted branches are saved before a prune; never held, nothing is asked.
      plan = await planPrune(repoRoot, common, { env: gitEnv(), log: opts.log ?? (() => {}) });
      if (!plan.saved) {
        unfetched.push("origin was not fetched: the names of its deleted branches are not saved yet; try again in a few minutes");
        continue;
      }
    }
    const configured = (await git(repoRoot, ["config", "--get-all", `remote.${remote}.fetch`]).catch(() => "")).split("\n").map((s) => s.trim()).filter(Boolean);
    // Refspecs named on the command line replace the configured ones, so those are named too.
    const specs = configured.length ? configured : [`+refs/heads/*:refs/remotes/${remote}/*`];
    // The wait past the limit is for a fetch that first follows another one of this repository.
    const fetching = fetchRemote(repoRoot, ["--quiet", "--no-tags", remote, ...specs, `+refs/backup/*:${BACKUP_REFS}${remote}/*`], { env: gitEnv(), limitMs, fresh: true, prune: plan?.prune ?? true });
    // Hung on the fetch itself, which goes on past this wait, and run whether it worked or not: git prunes before it downloads.
    const after = plan?.after;
    const fetched = after ? fetching.then(async (r) => { await after().catch(() => {}); return r; }) : fetching;
    const res = await waitAtMost(fetched, limitMs + 30_000);
    // Served, but for branches an old bookmark leaves no place for: what they hold is asked of the remote (remotesNow).
    if (res?.code === 1 && !res.timedOut && (await blockedBranches(repoRoot, remote, gitEnv()))) continue;
    if (!res?.ok) failed.push(`${remote} (${!res || res.timedOut ? "timed out" : why(res)})`);
  }
  const said = [...(failed.length ? [`could not fetch ${failed.join(", ")}`] : []), ...unfetched];
  return said.length ? said.join("; ") : null;
}

/** One fetch for the checks of one destroy (before teardown, then as it trashes), seconds apart. */
export function fetchOnce(repoRoot: string): () => Promise<string | null> {
  let run: Promise<string | null> | null = null;
  return () => (run ??= fetchRemotes(repoRoot));
}

/** Origin's default branch as it is now when it already holds everything HEAD does (worktreeGc.ts contentAlreadyInBase). */
async function contentOnDefault(tree: string, main: RemotesNow["main"]): Promise<string | null> {
  if (!main?.here) return null;
  const { contentAlreadyInBase } = await import("../worktreeGc.js");
  const { createGitCapabilityStore } = await import("../gitCapability.js");
  return (await contentAlreadyInBase(tree, main.oid, createGitCapabilityStore()).catch(() => false)) ? main.name : null;
}

// ---------------------------------------------------------------------------
// processes
// ---------------------------------------------------------------------------

const under = (p: string, roots: readonly string[]) => roots.some((r) => p === r || p.startsWith(`${r}/`));

/**
 * What one reading found of a process: `reading` is null when it works in the tree (its working directory, the program
 * it runs, a file open for writing; with lsof a loaded library too), else the files it only has open for reading. An open
 * directory is left out: a search from the main checkout (`find .`) holds the directories it is inside, in every worktree on its
 * way, and nine finished trees were refused for two such searches in half an hour (Dec 25).
 */
type Seen = TreeProcess & { reading: Set<string> | null };

/** How long a file open only for reading has to stay open to count: a search is through a file well within it, while a
 *  script running from the tree or a log being followed keeps its file. */
const READER_RECHECK_MS = 1_000;

/** Linux: every process's working directory, program and open files, from /proc. Only its short name is read, never its arguments. */
function procProcesses(roots: readonly string[]): Seen[] | null {
  let pids: string[];
  try {
    pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch {
    return null;
  }
  const found: Seen[] = [];
  for (const d of pids) {
    const pid = Number(d);
    if (pid === process.pid) continue;
    let works = false;
    const reading = new Set<string>();
    for (const link of ["cwd", "exe"]) {
      try { works ||= under(fs.readlinkSync(`/proc/${d}/${link}`), roots); } catch { /* gone, or another user's */ }
    }
    if (!works) {
      let fds: string[] = [];
      try { fds = fs.readdirSync(`/proc/${d}/fd`); } catch { /* gone, or another user's */ }
      for (const fd of fds) {
        try {
          const file = fs.readlinkSync(`/proc/${d}/fd/${fd}`);
          if (!under(file, roots) || fs.statSync(`/proc/${d}/fd/${fd}`).isDirectory()) continue;
          // The open flags, in octal; the low two bits are the access mode, 0 for reading only.
          const flags = /^flags:\s*([0-7]+)/m.exec(fs.readFileSync(`/proc/${d}/fdinfo/${fd}`, "utf-8"))?.[1];
          if (flags === undefined || (parseInt(flags, 8) & 3) !== 0) { works = true; break; }
          reading.add(file);
        } catch { /* closed meanwhile */ }
      }
    }
    if (!works && !reading.size) continue;
    let command = "?";
    try { command = fs.readFileSync(`/proc/${d}/comm`, "utf-8").trim() || "?"; } catch { /* gone meanwhile */ }
    found.push({ pid, command, reading: works ? null : reading });
  }
  return found;
}

/**
 * Elsewhere: lsof's process id, short command name, and each open file's descriptor, access mode, type and name
 * (-Fpcfatn), never the arguments. -nP: it lists sockets too, and without it looks up a host name for each connection
 * (5 to 9 s on a Mac where -nP takes 0.1 s).
 */
async function lsofProcesses(roots: readonly string[]): Promise<Seen[] | null> {
  let out: string;
  try {
    out = String((await execFileAsync("lsof", ["-nP", "-w", "-Fpcfatn"], { encoding: "utf-8", timeout: 60_000, maxBuffer: 256 * 1024 * 1024 })).stdout);
  } catch (err: any) {
    // lsof exits 1 when some processes cannot be read, with the rest on stdout. Killed, it printed only a part.
    if (err?.killed || err?.signal || err?.code === "ENOENT") return null;
    out = String(err?.stdout ?? "");
  }
  if (!out.trim()) return null;
  const found = new Map<number, Seen>();
  let pid = 0;
  let command = "?";
  let file = { fd: "", access: "", type: "" };
  for (const line of out.split("\n")) {
    const value = line.slice(1);
    if (line.startsWith("p")) { pid = Number(value); command = "?"; }
    else if (line.startsWith("c")) command = value;
    else if (line.startsWith("f")) file = { fd: value, access: "", type: "" };
    else if (line.startsWith("a")) file.access = value;
    else if (line.startsWith("t")) file.type = value;
    else if (line.startsWith("n") && pid && pid !== process.pid && under(value, roots)) {
      // Descriptors are numbers; anything else (cwd, txt, mem) is where the process runs or what it runs.
      const opened = /^\d+$/.test(file.fd);
      if (opened && file.type === "DIR") continue;
      const seen = found.get(pid) ?? { pid, command, reading: new Set<string>() };
      if (opened && file.access === "r") seen.reading?.add(value);
      else seen.reading = null;
      found.set(pid, seen);
    }
  }
  return [...found.values()];
}

export const readTreeProcesses: ReadProcesses = async (roots) => {
  const read = async () => (procReading.available() && fs.existsSync("/proc/self/fd") ? procProcesses(roots) : lsofProcesses(roots));
  const first = await read();
  if (!first) return null;
  const holding = new Map(first.filter((p) => !p.reading).map((p) => [p.pid, p]));
  if (holding.size < first.length) {
    await new Promise((r) => setTimeout(r, READER_RECHECK_MS));
    const again = await read();
    if (!again) return null;
    const before = new Map(first.map((p) => [p.pid, p.reading]));
    // Whoever works in the tree by now counts, seen the first time or not, and so does a reader still on the same file.
    for (const p of again) if (!p.reading || [...p.reading].some((f) => before.get(p.pid)?.has(f))) holding.set(p.pid, p);
  }
  return [...holding.values()].map(({ pid, command }) => ({ pid, command }));
};

// ---------------------------------------------------------------------------
// the judgment
// ---------------------------------------------------------------------------

/** `git status --porcelain=v1 -z` entries: [code, path], a rename's source dropped. */
function statusEntries(out: string): Array<[string, string]> {
  const parts = out.split("\0");
  const entries: Array<[string, string]> = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (rec.length < 4) continue;
    const code = rec.slice(0, 2);
    entries.push([code, rec.slice(3)]);
    if (/[RC]/.test(code)) i++;
  }
  return entries;
}

/** A path of codecast's own in a tree, never work: its destroy mark, the .git link, and the `shared` symlinks. */
function isOurs(tree: string, shared: readonly string[] | undefined, rel: string): boolean {
  const bare = rel.replace(/\/+$/, "");
  if (bare === destroyMarkName || bare === `.git`) return true;
  if (!shared?.some((s) => s.replace(/^\.\/+|\/+$/g, "") === bare)) return false;
  try { return fs.lstatSync(path.join(tree, bare)).isSymbolicLink(); } catch { return false; }
}

/** Tools' machine state (SYNC_MACHINE_DIRS: setup logs, workspace records) is written by tools, never work. A folder in
 *  a tree root among them is a checkout of its own, which judgeTree names as nested; a file loose there counts. */
async function machineState(): Promise<(rel: string) => boolean> {
  const { SYNC_MACHINE_DIRS } = await import("../cloud/syncSide.js");
  return (rel) => {
    const root = NESTED_TREE_ROOTS.find((r) => rel.startsWith(`${r}/`));
    if (root) return rel.slice(root.length + 1).replace(/\/$/, "").includes("/") || rel.endsWith("/");
    return SYNC_MACHINE_DIRS.some((d) => !NESTED_TREE_ROOTS.includes(d) && (rel === d || rel === `${d}/` || rel.startsWith(`${d}/`)));
  };
}

/** The changed and untracked files of a checkout, ignored ones and codecast's own left out. Throws when git status fails. */
export async function uncommittedPaths(tree: string, shared?: readonly string[]): Promise<string[]> {
  const machine = await machineState();
  return statusEntries(await git(tree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).filter(([code, p]) => !isOurs(tree, shared, p) && !(code === "??" && machine(p))).map(([, p]) => p).sort();
}

/** Why `tree` must be kept, as lines a person can act on, and what was seen, for the recheck. Never throws. */
export async function judgeTree(repoRoot: string, tree: string, opts: JudgeOptions = {}): Promise<TreeJudgment> {
  const holds: Hold[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const seen: TreeSeen = { head: "", files: {}, nested: [], pids: [], unchecked: [] };
  const real = realOr(tree);
  const roots = [...new Set([tree, real, ...(opts.formerPath ? [opts.formerPath, realOr(opts.formerPath)] : [])])];
  // Installs and build output (SYNC_REBUILT_DIRS) are written by tools too.
  const { SYNC_REBUILT_DIRS } = await import("../cloud/syncSide.js");
  const rebuilt = new Set(SYNC_REBUILT_DIRS);
  const machine = await machineState();
  const own = await git(tree, ["rev-parse", "--show-toplevel"]).then((s) => realOr(s.trim()), () => null);
  if (own !== real) {
    holds.push({ kind: "unchecked", key: "no-checkout", line: "git does not see it as a checkout of its own (it has no working .git link), so whether it holds uncommitted work or commits cannot be checked" });
  } else {
    try {
      const paths = await uncommittedPaths(tree, opts.shared);
      if (paths.length) {
        holds.push({ kind: "uncommitted", line: `${plural(paths.length, "uncommitted or untracked file")}: ${listed(paths)}`, key: "uncommitted" });
        for (const p of paths) seen.files[p] = statKey(path.join(tree, p));
      }
    } catch (err) {
      holds.push({ kind: "unchecked", key: "status-failed", line: `git status failed (${why(err)}), so its uncommitted files cannot be checked` });
    }

    try {
      // --directory: a wholly ignored directory is one line, never walked.
      const ignored = (await git(tree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])).split("\0").filter(Boolean);
      const observed = ignored.filter((p) => {
        if (isOurs(tree, opts.shared, p) || p.startsWith(".codecast/") || machine(p)) return false;
        if (p.split("/").some((seg) => rebuilt.has(seg)) || p.endsWith(".tsbuildinfo")) return false;
        return true;
      }).sort();
      // Record the tree independently of main. A copied env can stop matching main without
      // changing here, and an edit here must stay visible even if main receives the same edit.
      const unexpected = observed.filter((p) => p.endsWith("/") || !sameFile(path.join(tree, p), path.join(repoRoot, p)));
      for (const p of opts.legacyIgnoredFiles ? unexpected : observed) seen.files[p] = statKey(path.join(tree, p));
      if (unexpected.length) {
        warnings.push(`${plural(unexpected.length, "ignored file")} outside node_modules and build output, lost with the tree: ${listed(unexpected)}`);
      }
    } catch (err) {
      warnings.push(`its ignored files could not be listed (${why(err)})`);
    }

    const head = (await git(tree, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => "")).trim();
    seen.head = head;
    if (head && !opts.noRemote) {
      const fetchFailed = await (opts.fetch ?? (() => fetchRemotes(repoRoot)))();
      const now = fetchFailed ? { failed: fetchFailed } : await remotesNow(repoRoot);
      if ("failed" in now) {
        holds.push({ kind: "unchecked", key: "fetch-failed", line: `${now.failed}, so whether its commits are on a remote cannot be told` });
      } else {
        try {
          const list = await listWorktrees(repoRoot, 60_000, gitEnv());
          const input = beyond(["HEAD"], [...now.tips, ...otherHeads(list, roots)]);
          const count = Number(await gitRead(tree, ["rev-list", "--count", "--stdin"], { input }));
          if (count > 0) {
            const onMain = await contentOnDefault(tree, now.main);
            if (onMain) {
              notes.push(`its ${plural(count, "commit")} on no remote ${count === 1 ? "is" : "are"} already on ${onMain} by content (a squash merge or a rebased landing makes new commits), so ${count === 1 ? "it counts" : "they count"} as pushed`);
            } else {
              const subjects = (await gitRead(tree, ["log", `-n${SHOWN}`, "--format=%h %s", "--stdin"], { input })).split("\n").filter(Boolean).map((s) => (s.length > 70 ? `${s.slice(0, 69)}…` : s));
              holds.push({ kind: "unpushed", line: `${plural(count, "commit")} on no remote: ${subjects.join("; ")}${count > SHOWN ? ` and ${count - SHOWN} more` : ""}`, key: `unpushed:${count}` });
            }
          }
        } catch (err) {
          holds.push({ kind: "unchecked", key: "unpushed-failed", line: `git could not tell which of its commits are on a remote (${why(err)})` });
        }
      }
    }
  }

  // Nested: a worktree git lists inside it, or any folder in a tree root (made by hand, half made, a clone, or one
  // whose registration was pruned), git listing it or not.
  try {
    const nested = new Set<string>();
    for (const line of (await listWorktrees(repoRoot, 60_000, gitEnv())).split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      const at = line.slice("worktree ".length);
      const root = roots.find((r) => at.startsWith(`${r}/`));
      if (root && fs.existsSync(path.join(tree, at.slice(root.length + 1)))) nested.add(at.slice(root.length + 1));
    }
    for (const root of NESTED_TREE_ROOTS) {
      const inner = path.join(tree, root);
      let names: string[] = [];
      try { names = fs.readdirSync(inner); } catch { /* none */ }
      for (const n of names) {
        if (!n.startsWith(TRASH_PREFIX) && fs.statSync(path.join(inner, n), { throwIfNoEntry: false })?.isDirectory()) nested.add(`${root}/${n}`);
      }
    }
    if (nested.size) {
      const all = [...nested].sort();
      holds.push({ kind: "nested", line: `${plural(all.length, "worktree")} nested inside it: ${listed(all)}`, key: "nested" });
      seen.nested = all;
    }
  } catch (err) {
    holds.push({ kind: "unchecked", key: "nested-failed", line: `git could not list the worktrees (${why(err)}), so a tree nested inside it cannot be ruled out` });
  }

  const procs = await (opts.processes ?? readTreeProcesses)(roots).catch(() => null);
  if (!procs) {
    holds.push({ kind: "unchecked", key: "processes-failed", line: "which processes work in it could not be read" });
  } else if (procs.length) {
    const sorted = [...procs].sort((a, b) => a.pid - b.pid);
    holds.push({ kind: "process", line: `${plural(sorted.length, "process", "processes")} with a working directory or an open file in it: ${listed(sorted.map((p) => `pid ${p.pid} (${p.command})`))}`, key: "process" });
    seen.pids = sorted.map((p) => p.pid);
  }

  seen.unchecked = holds.filter((h) => h.kind === "unchecked").map((h) => h.key).sort();
  return { holds, warnings, notes, seen };
}

/** Whether two files hold the same bytes (a copied `.env` the tree never changed). Large ones are not read. */
function sameFile(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size || sa.size > 8 * 1024 * 1024) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/** The refusal `cast ws destroy` prints, every reason named. */
export class DestroyRefused extends Error {
  constructor(readonly name: string, readonly judgment: TreeJudgment) {
    super([
      `refused: ${name} still holds work only it has:`,
      ...judgment.holds.map((h) => `  - ${h.line}`),
      ...judgment.warnings.map((w) => `  - also ${w}`),
      `Commit and push what you need, stop what runs there, or pass --force to remove it anyway (what it holds is then lost).`,
    ].join("\n"));
  }
}

export type DestroyOptions = {
  despiteRuns?: boolean;
  /** Remove the tree even though it holds work; `say` is told what is lost. */
  force?: boolean;
  /** Lines for the person: warnings, and with `force` what is lost. */
  say?: (line: string) => void;
  /** Who works in the tree (tests). */
  processes?: ReadProcesses;
};

/** `cast ws destroy`'s check (lifecycle.ts destroyWorkspace): refuse a tree that holds work unless forced, say what
 *  is lost and warned of, and give the hooks that mark its trash for the recheck. */
export async function guardDestroy(repoRoot: string, name: string, tree: string, shared: string[] | undefined, opts: DestroyOptions) {
  // Codecast's own typecheck watchers (`cast check`) sit in a tree for up to 45 minutes after the last ask and hold no
  // work: they stop first, as a run's released tree has them stopped (runWorktree.ts), and their tsc a moment after.
  const stopped = await (await import("../check.js")).stopWatchersAndWait(tree);
  if (stopped.length) {
    opts.say?.(`${name}: stopped ${plural(stopped.length, "typecheck watcher")} in it`);
    const read = opts.processes ?? readTreeProcesses;
    for (const until = Date.now() + 5_000; Date.now() < until && ((await read([tree, realOr(tree)]).catch(() => null))?.length ?? 0) > 0; ) await new Promise((r) => setTimeout(r, 100));
  }
  const fetch = fetchOnce(repoRoot);
  const judged = await judgeTree(repoRoot, tree, { shared, processes: opts.processes, fetch });
  if (judged.holds.length && !opts.force) throw new DestroyRefused(name, judged);
  for (const note of judged.notes) opts.say?.(`${name}: ${note}`);
  if (judged.holds.length) opts.say?.([`--force: ${name} goes with what it holds, which is lost:`, ...judged.holds.map((h) => `  - ${h.line}`)].join("\n"));
  for (const warning of judged.warnings) opts.say?.(`warning: ${name} holds ${warning}`);
  return destroyTrashHooks(repoRoot, name, tree, { forced: !!opts.force, shared, say: opts.say, processes: opts.processes, fetch });
}

// ---------------------------------------------------------------------------
// the trash: its git directory, its mark, the recheck
// ---------------------------------------------------------------------------

const destroyMarkName = path.basename(destroyMarkOf("/x", false));

export type DestroyMark = {
  v: 1;
  /** Version of seen.files. Absent on older marks that omitted ignored copies matching main.
   * Keep the envelope at v1 so older sweep processes still read and check the mark. */
  filesVersion?: 2;
  repoRoot: string;
  name: string;
  formerPath: string;
  trashedAt: string;
  forced: boolean;
  /** What the checks saw as it was trashed; the recheck keeps the tree only for work that is new since. */
  seen: TreeSeen;
  /** The branch it had checked out, set back when the tree is restored and the branch still points where it did. */
  branch?: string;
  shared?: string[];
  /** Who asked: their agent session, if any, else the person at this machine. */
  asker: { session: string | null; user: string };
};

/**
 * Move a linked worktree's git directory (`<common>/worktrees/<id>`: its HEAD, index and logs) into the tree as its
 * `.git`, its common directory named absolutely. Git still answers for the tree there; `git worktree list` and the
 * branch it held no longer name it. False when the tree is no linked worktree (a clone, a half made folder).
 */
export function takeGitDirInto(tree: string): boolean {
  const dotGit = path.join(tree, ".git");
  let admin: string;
  let common: string;
  try {
    if (!fs.lstatSync(dotGit).isFile()) return false;
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf-8"));
    if (!m) return false;
    admin = path.resolve(tree, m[1].trim());
    common = path.resolve(admin, fs.readFileSync(path.join(admin, "commondir"), "utf-8").trim());
  } catch {
    return false;
  }
  const staged = path.join(tree, `.git-${randomUUID()}`);
  moveDir(admin, staged);
  fs.writeFileSync(path.join(staged, "commondir"), `${common}\n`);
  fs.rmSync(dotGit, { force: true });
  fs.renameSync(staged, dotGit);
  // HEAD pinned to its commit: deleting the branch after a destroy (Local CI's scratch does, right away) must not
  // leave the recheck an unborn HEAD that reads every file as untracked.
  try {
    const head = execFileSync("git", ["-C", tree, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { encoding: "utf-8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (head) fs.writeFileSync(path.join(dotGit, "HEAD"), `${head}\n`);
  } catch { /* unborn: nothing to pin */ }
  return true;
}

/** The branch a linked worktree has checked out, read before its git directory is taken in; null when detached. */
function branchOf(tree: string): string | null {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(tree, ".git"), "utf-8"));
    const head = m ? fs.readFileSync(path.join(path.resolve(tree, m[1].trim()), "HEAD"), "utf-8").trim() : "";
    return head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : null;
  } catch {
    return null;
  }
}

/** Undo takeGitDirInto for a tree now at `tree`, which will stand at `standsAt`: its git directory back under the common
 *  one, linked both ways, and `branch` checked out again when it still points at the pinned commit and no other worktree has it. */
export function giveGitDirBack(tree: string, branch?: string | null, standsAt = tree): void {
  const dotGit = path.join(tree, ".git");
  let common: string;
  try {
    if (!fs.statSync(dotGit).isDirectory()) return;
    common = fs.readFileSync(path.join(dotGit, "commondir"), "utf-8").trim();
  } catch {
    return; // a clone's own .git, or none
  }
  if (!path.isAbsolute(common)) return;
  fs.rmSync(path.join(dotGit, destroyMarkName), { force: true });
  const admin = placeGitDir({ from: dotGit, common, id: path.basename(standsAt).replace(/[^A-Za-z0-9._-]/g, "-") || "kept", tree, standsAt });
  if (!branch || branchTaken(common, branch)) return;
  try {
    const at = (ref: string) => execFileSync("git", ["-C", tree, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf-8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (at(`refs/heads/${branch}^{commit}`) === at("HEAD")) fs.writeFileSync(path.join(admin, "HEAD"), `ref: refs/heads/${branch}\n`);
  } catch { /* the branch is gone or moved: it stays detached at its commit */ }
}

export function readDestroyMark(trash: string): DestroyMark | null {
  for (const file of [destroyMarkOf(trash, true), destroyMarkOf(trash, false)]) {
    try {
      const mark = JSON.parse(fs.readFileSync(file, "utf-8")) as DestroyMark;
      if (mark?.v === 1 && mark.formerPath && mark.repoRoot) return mark;
    } catch { /* not this one */ }
  }
  return null;
}

/**
 * The trashWhile hooks for a destroy: once `formerPath` is renamed to its trash, take its git directory in, judge it
 * there and write the mark; on a failed destroy, give the git directory back before the tree goes back. A mark that
 * cannot be written (a full disk) is said, and that trash is deleted with no recheck: refusing would keep a tree on
 * the very disk that needs the room.
 */
export function destroyTrashHooks(repoRoot: string, name: string, formerPath: string, o: { forced: boolean; shared?: string[]; say?: (line: string) => void; processes?: ReadProcesses; fetch?: () => Promise<string | null> }) {
  let branch: string | null = null;
  return {
    prepare: async (trash: string) => {
      branch = branchOf(trash);
      const linked = takeGitDirInto(trash);
      const judged = await judgeTree(repoRoot, trash, { formerPath, shared: o.shared, processes: o.processes, fetch: o.fetch });
      const { sessionIdFromEnv } = await import("../sessionIdentity.js");
      const { osUserName } = await import("../agentEnv.js");
      const mark: DestroyMark = {
        v: 1, filesVersion: 2, repoRoot, name, formerPath, trashedAt: new Date().toISOString(), forced: o.forced, seen: judged.seen,
        ...(branch ? { branch } : {}), ...(o.shared?.length ? { shared: o.shared } : {}),
        asker: { session: sessionIdFromEnv(), user: (() => { try { return osUserName(); } catch { return "unknown"; } })() },
      };
      try {
        fs.writeFileSync(destroyMarkOf(trash, linked || isDir(path.join(trash, ".git"))), `${JSON.stringify(mark, null, 2)}\n`);
      } catch (err) {
        o.say?.(`warning: the check before its delete is skipped: its mark could not be written (${(err as Error).message})`);
      }
    },
    undo: (trash: string) => {
      fs.rmSync(destroyMarkOf(trash, false), { force: true });
      giveGitDirBack(trash, branch, formerPath);
    },
  };
}

const isDir = (p: string) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

export type ReapResult =
  | { deleted: true }
  | { deleted: false; deferred: string[] }
  | { deleted: false; keptAt: string; changed: string[]; told: string };

/**
 * What appeared in a trashed tree since it was trashed: a moved HEAD, a file written or changed, a nested tree or a
 * process that was not there. A hold that went away, or one the destroy was forced over, is nothing new.
 */
export function newWork(before: TreeSeen, now: TreeSeen, headLine: () => string): string[] {
  const found: string[] = [];
  if (now.head && now.head !== before.head) found.push(`a commit was made in it: ${headLine()}`);
  const files = Object.keys(now.files).filter((p) => before.files[p] !== now.files[p]).sort();
  if (files.length) found.push(`${plural(files.length, "file")} written or changed in it: ${listed(files)}`);
  const nested = now.nested.filter((n) => !before.nested.includes(n));
  if (nested.length) found.push(`${plural(nested.length, "worktree")} made inside it: ${listed(nested)}`);
  const pids = now.pids.filter((p) => !before.pids.includes(p));
  if (pids.length) found.push(`${plural(pids.length, "process", "processes")} started working in it: ${listed(pids.map((p) => `pid ${p}`))}`);
  return found;
}

/**
 * Before a destroyed tree's trash is deleted: judge it again and delete it unless new work appeared in it, which puts
 * it back (where it stood when that is free) and tells whoever asked. A check that cannot answer now, and could when it
 * was trashed, leaves the trash for a later sweep (CHECK_RETRY_MS): neither deleted nor put back. Commits are judged by
 * HEAD alone, so a remote that cannot be reached at sweep time changes nothing. Trash with no mark is deleted as any other.
 */
export async function reapDestroyed(trash: string, deps: { processes?: ReadProcesses; tell?: (mark: DestroyMark, body: string) => Promise<string> } = {}): Promise<ReapResult> {
  const mark = readDestroyMark(trash);
  if (!mark?.seen) {
    return deleteChecked(trash);
  }
  const now = await judgeTree(mark.repoRoot, trash, { formerPath: mark.formerPath, shared: mark.shared, processes: deps.processes, noRemote: true, legacyIgnoredFiles: mark.filesVersion !== 2 });
  const deferred = now.holds.filter((h) => h.kind === "unchecked" && !mark.seen.unchecked.includes(h.key)).map((h) => h.line);
  if (deferred.length) return { deleted: false, deferred };
  const head = await git(trash, ["log", "-1", "--format=%h %s", "HEAD"]).then((s) => s.trim(), () => now.seen.head.slice(0, 10));
  const changed = newWork(mark.seen, now.seen, () => head);
  if (!changed.length) {
    return deleteChecked(trash);
  }
  const keptAt = restoreTrash(trash, mark);
  const again = `cast ws destroy ${path.basename(keptAt)}${mark.forced ? " --force" : ""}`;
  const body = [
    `cast ws destroy ${mark.name}: the tree was kept, not deleted. Just before its delete it was checked again, and new work had appeared in it:`,
    ...changed.map((l) => `- ${l}`),
    `It is back at ${keptAt} (no workspace record). Once what it holds is safe elsewhere, remove it with ${again}.`,
  ].join("\n");
  const told = await (deps.tell ?? tellAsker)(mark, body);
  return { deleted: false, keptAt, changed, told };
}

const DELETE_RUNNING = "another delete is running on this disk";

/** Whether another delete holds the sweep lock of the disk `trash` lies on. */
function deleteRunning(trash: string): boolean {
  try {
    betweenDeletes(path.dirname(trash), () => {});
    return false;
  } catch {
    return true;
  }
}

/**
 * reapDestroyed for the recheck a sweep starts, in a process of its own. While another delete runs it waits, however
 * long: the sweep that started this one may itself be deleting for minutes, and on a quiet checkout no later sweep may
 * come. The tree is judged anew once the lock is free. A wait keeps the claim young, so no other sweep starts a second
 * recheck of it, and ends when the claim is gone. A check that failed (the processes in the tree could not be read, say)
 * is asked five times in all, then left for a later sweep.
 */
export async function reapPatiently(trash: string, deps: Parameters<typeof reapDestroyed>[1] & { wait?: () => Promise<unknown> } = {}): Promise<ReapResult> {
  const wait = deps.wait ?? (() => new Promise((r) => setTimeout(r, 1_000)));
  const gone: ReapResult = { deleted: false, deferred: ["it is no longer there"] };
  for (let checks = 1; ; ) {
    if (!fs.existsSync(trash)) return gone;
    const result = await reapDestroyed(trash, deps);
    if (!("deferred" in result)) return result;
    const met = result.deferred.includes(DELETE_RUNNING);
    if (!met && ++checks > 5) return result;
    do {
      await wait();
      const now = new Date();
      try { fs.utimesSync(trash, now, now); } catch { return gone; }
    } while (met && deleteRunning(trash));
  }
}

/** Delete a judged tree, or leave it for a later sweep, which judges it again, while another delete holds the sweep lock. */
async function deleteChecked(trash: string): Promise<ReapResult> {
  if (trashHeld(trash)) return { deleted: false, deferred: ["it is on this host's never-touch list"] }; // held since the sweep claimed it
  return await removeUnderSweepLock(trash) ? { deleted: true } : { deleted: false, deferred: [DELETE_RUNNING] };
}

export function restoreTrash(trash: string, mark: DestroyMark): string {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const parent = path.dirname(mark.formerPath);
  // Where it stood, unless that is taken, or its parent tree went meanwhile: then beside the trash.
  const target = !fs.existsSync(parent) ? path.join(path.dirname(trash), `${path.basename(mark.formerPath)}-kept-${stamp}`)
    : fs.existsSync(mark.formerPath) ? `${mark.formerPath}-kept-${stamp}` : mark.formerPath;
  fs.renameSync(trash, target);
  fs.rmSync(destroyMarkOf(target, false), { force: true });
  giveGitDirBack(target, mark.branch);
  return target;
}

/** Where a kept tree's notice waits for a person who asked from no session: `cast ws destroy` and `ls` print it. */
export const keptNoticesFile = (repoRoot: string) => path.join(repoRoot, ".codecast", "kept-trees.log");

/** Tell the session that asked, as a message; a person, or a send that failed, gets the notice in keptNoticesFile. */
async function tellAsker(mark: DestroyMark, body: string): Promise<string> {
  if (mark.asker.session) {
    try {
      const { cliEndpoint } = await import("../secrets/signinBrowser.js");
      const { cliFetch } = await import("../cliHttp.js");
      const ep = cliEndpoint();
      if (!ep) throw new Error("this machine is signed out");
      const res = await cliFetch(`${ep.siteUrl}/cli/messages/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_token: ep.apiToken, to: mark.asker.session, name: "cast ws destroy", body, wake: true, intent: "inform", client_id: `ws-kept-${randomUUID()}` }),
      }, { timeoutMs: 15_000 });
      const out = await res.json().catch(() => null) as { error?: string } | null;
      if (!res.ok || out?.error) throw new Error(out?.error ?? `HTTP ${res.status}`);
      return `session ${mark.asker.session}`;
    } catch (err) {
      fs.appendFileSync(keptNoticesFile(mark.repoRoot), `${body}\n(could not message session ${mark.asker.session}: ${(err as Error).message})\n\n`);
      return keptNoticesFile(mark.repoRoot);
    }
  }
  fs.mkdirSync(path.dirname(keptNoticesFile(mark.repoRoot)), { recursive: true });
  fs.appendFileSync(keptNoticesFile(mark.repoRoot), `${body}\n\n`);
  return keptNoticesFile(mark.repoRoot);
}

/**
 * The kept-tree notices waiting for a person. With `mayTake` they are taken (the file goes), so each prints once; without
 * it, on a machine kept for its records or whose reservation was never read, or while the never-touch list covers the
 * file or cannot be read, they are only read and stay for later.
 */
export function keptNotices(repoRoot: string, mayTake: boolean): string | null {
  const file = keptNoticesFile(repoRoot);
  if (!mayTake || !knownNotForRecords() || heldReason(file)) {
    try { return fs.readFileSync(file, "utf-8").trim() || null; } catch { return null; }
  }
  const taken = `${file}.${process.pid}`;
  try {
    fs.renameSync(file, taken);
  } catch {
    return null;
  }
  try {
    return fs.readFileSync(taken, "utf-8").trim() || null;
  } finally {
    fs.rmSync(taken, { force: true });
  }
}
