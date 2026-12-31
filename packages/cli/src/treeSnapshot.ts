/**
 * Turn snapshots: a true file history of a checkout, one commit per turn, kept
 * in git and cheap enough to take at every turn end.
 *
 * The transcript records the edits an agent made through its Edit and Write
 * tools. It does not see an edit made by a shell command, a formatter, a test
 * that rewrites a fixture, or a person in their own editor. The working tree
 * is the only ground truth, so the daemon records the tree itself at the end
 * of every turn that could have touched files.
 *
 * Cost is the whole design. createWipSnapshot (wipSnapshot.ts) builds its
 * index from scratch with `read-tree HEAD`, so every tracked file is read and
 * hashed again: 1.8 s on this repo at rest and 170 to 198 s under a load
 * average of 250 (measured 2026-10-06). This module keeps ONE persistent index
 * per checkout under the git dir, seeded once from the real index, so a later
 * pass only lstat()s the tree and hashes the files whose stat changed: 0.18 s
 * at rest for 7,800 files, and 0.07 s when the caller names the paths that
 * changed. The real .git/index, HEAD and branch are never touched.
 *
 * Snapshots chain. Each commit has HEAD as its first parent, so every reader
 * that expects `snapshot^` to be the base commit (restoreWipSnapshot,
 * applySnapshotFastForward, `cast ws acquire --start-point`) keeps working,
 * and the previous snapshot as its second parent, so pushing the chain tip to
 * the hidden ref publishes the whole history of the checkout for free. The
 * chain restarts every CHAIN_DEPTH_CAP snapshots, so a push stays short. The
 * chain's head, and the tip a new chain replaces, stay in this repository under
 * refs of their own (snapshotRefs.ts).
 *
 * One snapshot describes one checkout, not one session: sessions that share a
 * working tree share its snapshots, and the server row for each session says
 * so (tree_snapshots.checkout_key).
 */

import fs from "node:fs";
import path from "node:path";
import {
  BRANCH_TRAILER,
  SNAPSHOT_IDENTITY,
  WIP_SNAPSHOT_SUBJECT,
  git,
  gitTry,
  parseSnapshotTrailer,
  snapshotAdd,
  snapshotSlots,
} from "./wipSnapshot.js";
import { holdHead, keepReplacedTip, readHead, writeHead, type ChainHead } from "./snapshotRefs.js";
import { setupFilesStay } from "./workspace/leftOut.js";
import { heldInCommits, indexChanges, isHeldPath, putBackHeld } from "./snapshotFiles.js";
import { mainIsHere, remotesNowFetched } from "./remoteNow.js";
import { keyedSerial } from "./invalidateSync.js";

export const CHAIN_DEPTH_CAP = 400;
/** How many changed paths a snapshot carries by name; the count is always exact. */
export const CHANGED_PATHS_CAP = 200;
const DEPTH_TRAILER = "codecast-depth";
export const TAKEN_AT_TRAILER = "codecast-taken-at";

export interface TurnSnapshot {
  /** The snapshot commit: first parent HEAD, second parent the previous snapshot when chained. */
  sha: string;
  tree: string;
  /** The checkout's HEAD at the time. */
  base: string;
  branch: string;
  /** The previous snapshot in the chain, when the tree had one and the chain did not restart. */
  prev?: string;
  /** 1 for the first snapshot of a chain. */
  depth: number;
  /** Paths that differ from the previous snapshot (or from HEAD for a chain's first), capped. */
  changedPaths: string[];
  changedCount: number;
  /** The tree differs from HEAD's. */
  dirty: boolean;
  /** True when the tree equals the previous snapshot's: `sha` is that snapshot, nothing new was written. */
  unchanged: boolean;
  takenAt: number;
  /** This checkout's own work: the time it queued behind other checkouts' is left out. */
  tookMs: number;
  /** What a reader of the log should know about the chain itself. */
  notes: string[];
}

/** The per checkout state dir: inside the git dir, so a worktree gets its own and nothing is tracked. */
export async function snapshotStateDir(cwd: string): Promise<string | null> {
  const gitDir = await gitTry(cwd, ["rev-parse", "--absolute-git-dir"]);
  if (!gitDir) return null;
  return path.join(gitDir, "codecast");
}

/** Read the chain head without taking a snapshot (what `cast diff --turns` starts from). */
export async function chainHead(cwd: string): Promise<ChainHead | null> {
  const dir = await snapshotStateDir(cwd);
  if (!dir) return null;
  const head = readHead(dir);
  if (!head) return null;
  // A pruned object store, a rewritten git dir: the head file must never
  // point at something git cannot show.
  if ((await gitTry(cwd, ["cat-file", "-e", `${head.sha}^{commit}`])) === null) return null;
  return head;
}

/**
 * Make sure the persistent index exists. Seeded from the real index when the
 * checkout has one: its stat cache is what makes the first pass cheap. A
 * checkout with no index yet (a bare seed) starts from HEAD's tree.
 */
async function ensureIndex(cwd: string, stateDir: string): Promise<string> {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const idx = path.join(stateDir, "wip.index");
  clearStaleLock(`${idx}.lock`);
  if (fs.existsSync(idx)) return idx;
  const gitDir = path.dirname(stateDir);
  const real = path.join(gitDir, "index");
  if (fs.existsSync(real)) {
    fs.copyFileSync(real, idx);
    // Keep the original's mtime: git re-hashes an entry whose mtime is not
    // older than the index file ("racily clean"), and a copy stamped now would
    // vouch for a same-size edit made in the same second as the real index.
    const st = fs.statSync(real);
    fs.utimesSync(idx, st.atime, st.mtime);
  } else {
    await git(cwd, ["read-tree", "HEAD"], { ...process.env, GIT_INDEX_FILE: idx });
  }
  return idx;
}

/** Longer than any pass takes: a full `add -A` measured 170 to 198 s at a load of 250. */
export const STALE_INDEX_LOCK_MS = 10 * 60_000;

/**
 * The persistent index is ours alone, so a lock on it older than any pass is
 * a git killed mid-write (an overloaded machine's restarts did it on
 * 2026-10-07), and left in place it fails every snapshot of the checkout
 * from then on.
 */
function clearStaleLock(lock: string): void {
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > STALE_INDEX_LOCK_MS) fs.unlinkSync(lock);
  } catch {}
}

// One snapshot at a time per checkout: two turn ends landing together must
// not race on the index file.
const serialized = keyedSerial();

// Per checkout, what lets its queued snapshots go without a slot.
const queues = new Map<string, AbortController>();

/**
 * What a queued snapshot waits under. One that does not queue releases every
 * earlier snapshot of its checkout: those run first, so left waiting behind
 * other checkouts they would hold it up too. Later ones queue as usual.
 */
function queueSignal(stateDir: string, queue: boolean): AbortSignal | undefined {
  if (!queue) {
    queues.get(stateDir)?.abort();
    queues.delete(stateDir);
    return undefined;
  }
  const controller = queues.get(stateDir) ?? new AbortController();
  queues.set(stateDir, controller);
  return controller.signal;
}

/**
 * Entries the persistent index must not carry into the next pass, unless HEAD
 * tracks them (a tracked file matching an ignore pattern is still content, a
 * real submodule is still a submodule):
 *
 * - Entries the ignore rules now cover. `add -A` never drops a staged entry
 *   because .gitignore or .git/info/exclude named it later, so a scratch file
 *   staged before anyone excluded it rode every snapshot after, and every ship
 *   froze it as a change (Nov 14-15: 23 scratch files in two ships).
 * - Held files (snapshotFiles.ts): out when HEAD lacks them, back to HEAD's
 *   version when it tracks them. Unless `envFiles` keeps them, for a snapshot
 *   that is read here and not sent.
 * - Gitlinks. `add -A` records a directory holding a `.git` (a worktree or
 *   clone nested under an untracked dir) as an embedded repo, and from then on
 *   every `add -A` runs a dirty check inside that checkout: a status of its
 *   whole tree. On a checkout with 61 worktrees under an untracked
 *   `worktrees/` (Nov 21) one pass took 6.9 s real and 40 s of system CPU, and
 *   ignoring the dir changed nothing while the gitlinks stayed. With no
 *   gitlink in the index, `add -A` meets the nested checkout fresh, which costs
 *   one HEAD lookup, and this drops it again before the tree is written.
 *
 * Runs before the add, so an entry that became ignored or a gitlink an older
 * daemon left stops costing on the very next pass, and after it, so no newly
 * met nested checkout reaches the tree or the next pass. `top` is the
 * checkout's root, so a caller inside a subdirectory still cleans the whole
 * index and every path is root-relative.
 */
async function dropUnwanted(top: string, head: string, env: NodeJS.ProcessEnv, opts: { ignored: boolean; envFiles: boolean }): Promise<void> {
  // Compare the private index with the tree in Git, so a clean checkout never
  // needs an ignore lookup or a list of all its tracked files. A rename's
  // destination is an addition.
  const changes = await indexChanges(top, head, env);
  if (!opts.envFiles) await putBackHeld(top, changes, env);
  const drop: string[] = [];
  const files: string[] = [];
  const stays = opts.envFiles ? () => false : setupFilesStay(top);
  for (const c of changes) {
    if (c.treeMode !== "000000" || (!opts.envFiles && isHeldPath(c.path))) continue;
    if (c.mode === "160000" || (c.mode !== "000000" && stays(c.path))) drop.push(c.path);
    else if (opts.ignored && c.mode !== "000000") files.push(c.path);
  }
  if (files.length) {
    // Prefix paths to preserve leading whitespace through the git helper's
    // trim. --no-index lets Git apply current rules to previously staged files.
    const input = files.map(name => "./" + name).join("\0");
    const ignored = await gitTry(top, ["check-ignore", "--no-index", "-z", "--stdin"], env, input);
    if (ignored !== null) {
      for (const name of ignored.split("\0")) if (name) drop.push(name.slice(2));
    } else {
      // The previous snapshot can still name children of a directory that is
      // now a symlink. check-ignore refuses those paths; listing the private
      // index still applies ignore rules without traversing the new symlink.
      const listed = await gitTry(top, ["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"], env);
      const additions = new Set(files);
      for (const name of (listed ?? "").split("\0")) if (additions.has(name)) drop.push(name);
    }
  }
  // Not `git rm --cached`: before it drops a gitlink it runs `git status
  // --porcelain -uall` inside that checkout, untracked walk and all, which is
  // the very cost this removes. update-index edits the index and nothing else.
  if (drop.length) await git(top, ["update-index", "--force-remove", "-z", "--stdin"], env, drop.join("\0"));
}

/**
 * Snapshot the working tree of `cwd` (any directory inside a checkout; the
 * checkout is what gets snapshotted). Returns null outside a working tree
 * (including a directory inside a `.git`) or before the first commit.
 *
 * `opts.paths`: when the caller knows which paths changed (the turn's Edit and
 * Write calls), only those are re-read; the rest of the index is trusted. Pass
 * nothing to walk the whole tree (still cheap: stat only).
 * `opts.queue`: at most two of these scan at once across checkouts. Only for a
 * snapshot nothing waits on (a turn's end). A prompt's must hold the tree from
 * before the agent writes, a person waits on a rewind's, and the sweep has its
 * own limit; those wait only for their own checkout.
 * `opts.envFiles`: take the held files as they are on disk (the ship, which commits what the person chose).
 * `opts.restart`: begin a new chain, so nothing taken before is behind this one. Throws when the old tip cannot be kept.
 */
export async function createTurnSnapshot(
  cwd: string,
  opts: { paths?: string[]; exclude?: string[]; queue?: boolean; restart?: boolean; envFiles?: boolean } = {},
): Promise<TurnSnapshot | null> {
  const stateDir = await snapshotStateDir(cwd);
  if (!stateDir) return null;
  const queued = queueSignal(stateDir, opts.queue === true);
  // Wait inside the checkout lock so an interactive snapshot can hurry an
  // earlier turn. The ignore scan and the add share one slot and one timer.
  const capture = async (): Promise<TurnSnapshot | null> => {
    const started = Date.now();
    const head = await gitTry(cwd, ["rev-parse", "--verify", "HEAD"]);
    if (!head) return null;
    // No toplevel means no working tree to snapshot: a directory inside a
    // `.git` (a scratch dir an agent runs in under `.git/cast-line/…`) resolves
    // HEAD and a state dir, yet every `add` there fails "must be run in a work
    // tree", once per turn and sweep for as long as the session lives.
    const top = await gitTry(cwd, ["rev-parse", "--show-toplevel"]);
    if (!top) return null;
    const idx = await ensureIndex(cwd, stateDir);
    const env = { ...process.env, GIT_INDEX_FILE: idx };
    const envFiles = opts.envFiles === true;
    const excludes = (opts.exclude ?? []).map((p) => `:(exclude)${p}`);
    await dropUnwanted(top, head, env, { ignored: true, envFiles });
    if (opts.paths?.length) {
      // `add -A` on a pathspec stages adds, edits and deletions of just those
      // paths, but it refuses the whole call for a path that matches nothing
      // (never on disk, never in the index) or that .gitignore excludes. The
      // tool calls that name these paths can name both (a file an agent
      // created then deleted in one turn; a .env it wrote), so filter first:
      // keep a path that is on disk or in the index, and drop the ignored.
      const named = await namedPathsToAdd(cwd, opts.paths, env);
      if (named.length) await snapshotAdd(cwd, ["add", "-A", "--", ...named, ...excludes], env);
    } else {
      await snapshotAdd(cwd, ["add", "-A", "--", ".", ...excludes], env);
    }
    await dropUnwanted(top, head, env, { ignored: false, envFiles });
    const tree = await git(cwd, ["write-tree"], env);
    const branch = (await gitTry(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? "HEAD";
    const headTree = await git(cwd, ["rev-parse", `${head}^{tree}`]);
    const dirty = tree !== headTree;

    let prev = readHead(stateDir);
    const gitDir = path.dirname(stateDir);
    const notes: string[] = [];
    const note = (line: string | null) => { if (line) notes.push(line); };
    if (prev && (await gitTry(cwd, ["cat-file", "-e", `${prev.sha}^{commit}`])) === null) {
      note("its last snapshot is gone from git; a new chain begins");
      prev = null;
    }
    const takenAt = Date.now();

    if (prev && prev.tree === tree && !opts.restart) {
      note(await holdHead(gitDir, prev.sha));
      return {
        sha: prev.sha, tree, base: head, branch, depth: prev.depth,
        changedPaths: [], changedCount: 0, dirty, unchanged: true, takenAt, tookMs: Date.now() - started, notes,
      };
    }

    let chain = prev;
    if (prev && (opts.restart || prev.depth >= CHAIN_DEPTH_CAP)) {
      try {
        note(await keepReplacedTip(gitDir, prev.sha));
        chain = null;
      } catch (e) {
        // A full chain grows on until its tip can be kept; one a push must not send is not replaced without it.
        if (opts.restart) throw e;
      }
    }
    const depth = chain ? chain.depth + 1 : 1;
    const message = [
      WIP_SNAPSHOT_SUBJECT,
      ``,
      `${BRANCH_TRAILER}: ${branch}`,
      `${DEPTH_TRAILER}: ${depth}`,
      `${TAKEN_AT_TRAILER}: ${new Date(takenAt).toISOString()}`,
    ].join("\n");
    const parents = ["-p", head, ...(chain ? ["-p", chain.sha] : [])];
    const sha = await git(cwd, ["commit-tree", tree, ...parents, "-m", message], {
      ...process.env,
      ...SNAPSHOT_IDENTITY,
      GIT_AUTHOR_DATE: new Date(takenAt).toISOString(),
      GIT_COMMITTER_DATE: new Date(takenAt).toISOString(),
    });

    const against = chain ? chain.tree : headTree;
    const names = (await gitTry(cwd, ["diff-tree", "-r", "--name-only", against, tree])) ?? "";
    const changed = names ? names.split("\n").filter(Boolean) : [];

    writeHead(stateDir, { sha, tree, depth });
    note(await holdHead(gitDir, sha, chain?.sha));
    return {
      sha, tree, base: head, branch, prev: chain?.sha, depth,
      changedPaths: changed.slice(0, CHANGED_PATHS_CAP), changedCount: changed.length,
      dirty, unchanged: false, takenAt, tookMs: Date.now() - started, notes,
    };
  };
  return serialized(stateDir, () => queued ? snapshotSlots.run(capture, { hurry: queued }) : capture());
}

/**
 * The snapshot to push for `snap`: itself, or the first of a new chain when an
 * earlier snapshot behind it holds a held file (snapshotFiles.ts) or one the
 * ignore rules now cover. A push sends the whole chain, and dropUnwanted cleans
 * only the newest tree: an .env captured before anyone ignored it would still
 * go out inside the older one. A git that cannot answer restarts the chain
 * too. An ignored file today's HEAD still tracks never does: it is content.
 *
 * Null, with the reason to `refused`, when a commit the push would bring along
 * and `remote` lacks (any remote, when none is named) adds or changes a held
 * file: no new chain leaves that commit behind. So too when git cannot tell,
 * or when the remote does not say what it has now, with `unanswered` set: a
 * bookmark here can name a branch it deleted (remoteNow.ts). `env` is what the
 * push will run with, so a remote only the device's own key reaches answers.
 */
export async function snapshotToPush(cwd: string, snap: TurnSnapshot, opts: { remote?: string; env?: NodeJS.ProcessEnv; refused?: (why: string, unanswered?: boolean) => void } = {}): Promise<TurnSnapshot | null> {
  const heldBeyond = (tips: readonly string[]) => heldInCommits(cwd, snap.base, tips);
  // Origin's default branch not fetched yet would make its own history read as commits it lacks.
  const now = await remotesNowFetched(cwd, async (n) => mainIsHere(n) || !(await heldBeyond(n.tips))?.length, { remotes: opts.remote ? [opts.remote] : undefined, env: opts.env });
  if ("failed" in now) {
    opts.refused?.(now.failed, true);
    return null;
  }
  const held = await heldBeyond(now.tips);
  if (!held || held.length) {
    opts.refused?.(held ? `commits the remote lacks hold ${held.slice(0, 5).join(", ")}${held.length > 5 ? ` and ${held.length - 5} more` : ""}` : "git could not say what the commits the remote lacks hold");
    return null;
  }
  // A chain's first snapshot, just taken, has no other behind it and its own
  // tree is clean. An unchanged one may sit on an older HEAD: a commit since
  // squashed away to take a token out would go out as its parent.
  if (snap.depth <= 1 && !snap.unchanged) return snap;
  const top = await gitTry(cwd, ["rev-parse", "--show-toplevel"]);
  const captured = top && await gitTry(top, [
    "-c", "log.showSignature=false", "-c", "log.follow=false", "-c", "log.showRoot=true",
    "log", "-z", "--format=", "--name-only", "--no-renames", "--no-relative", "--diff-filter=AMT", "--diff-merges=first-parent", "--ignore-submodules=none",
    snap.sha, "--not", snap.base, "--",
  ]);
  if (top && captured === "") return snap;
  const names = [...new Set((captured || "").split("\0").filter(Boolean))];
  const setup = top ? names.filter(setupFilesStay(top)) : [];
  // Git carries a setup file it tracks; one it does not is in an older snapshot from before the list.
  const known = setup.length ? new Set((await gitTry(top!, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", snap.base]) ?? "").split("\0")) : null;
  if (top && names.length && !names.some(isHeldPath) && setup.every((name) => known!.has(name))) {
    const ignored = await gitTry(top, ["check-ignore", "--no-index", "-z", "--stdin"], undefined, names.map((name) => "./" + name).join("\0"));
    if (ignored === "") return snap;
    const listed = ignored && await gitTry(top, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", snap.base]);
    if (ignored && listed) {
      const tracked = new Set(listed.split("\0"));
      if (ignored.split("\0").every((name) => !name || tracked.has(name.slice(2)))) return snap;
    }
  }
  return createTurnSnapshot(cwd, { restart: true });
}

async function namedPathsToAdd(cwd: string, paths: string[], env: NodeJS.ProcessEnv): Promise<string[]> {
  const rel = paths
    .map((p) => (path.isAbsolute(p) ? path.relative(cwd, p) : p))
    .filter((p) => p && !p.startsWith("..") && !path.isAbsolute(p));
  if (!rel.length) return [];
  const inIndex = new Set(((await gitTry(cwd, ["ls-files", "-z", "--", ...rel], env)) ?? "").split("\0").filter(Boolean));
  const present = rel.filter((p) => inIndex.has(p) || fs.existsSync(path.join(cwd, p)));
  if (!present.length) return [];
  // check-ignore reports untracked paths an ignore rule matches; tracked ones
  // are never reported, which is the rule add itself applies.
  const ignored = new Set(((await gitTry(cwd, ["check-ignore", "-z", "--stdin"], env, present.join("\0"))) ?? "").split("\0").filter(Boolean));
  return present.filter((p) => !ignored.has(p));
}

/** The chain of snapshots behind `sha`, newest first, read from the commits themselves. */
export async function listChain(cwd: string, sha: string, limit = 500): Promise<Array<{ sha: string; tree: string; base: string; prev?: string; depth: number; takenAt?: number; branch?: string }>> {
  const out: Array<{ sha: string; tree: string; base: string; prev?: string; depth: number; takenAt?: number; branch?: string }> = [];
  let cur: string | null = sha;
  while (cur && out.length < limit) {
    const raw = await gitTry(cwd, ["show", "-s", "--format=%T%n%P%n%B", cur]);
    if (!raw) break;
    const [tree, parentsLine, ...body] = raw.split("\n");
    const parents = (parentsLine ?? "").split(" ").filter(Boolean);
    const message = body.join("\n");
    if (!message.startsWith(WIP_SNAPSHOT_SUBJECT)) break;
    const taken = parseSnapshotTrailer(message, TAKEN_AT_TRAILER);
    out.push({
      sha: cur, tree, base: parents[0], prev: parents[1], depth: Number(parseSnapshotTrailer(message, DEPTH_TRAILER) ?? 0),
      takenAt: taken ? Date.parse(taken) : undefined, branch: parseSnapshotTrailer(message, BRANCH_TRAILER),
    });
    cur = parents[1] ?? null;
  }
  return out;
}

/** A unified diff between two snapshots' trees (or a snapshot and its base). */
export async function diffSnapshots(cwd: string, from: string, to: string, opts: { stat?: boolean } = {}): Promise<string | null> {
  return gitTry(cwd, ["diff", ...(opts.stat ? ["--stat"] : []), `${from}^{tree}`, `${to}^{tree}`]);
}
