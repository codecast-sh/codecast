/**
 * The refs that hold a checkout's snapshot chain (treeSnapshot.ts) in this
 * repository. The chain's head is written in a file, which git does not read:
 * without a ref, git's own clean-up may take the chain.
 *
 *   refs/codecast/wip-head/checkout           the main checkout's present chain
 *   refs/codecast/wip-head/worktrees/<name>   a linked worktree's
 *   refs/codecast/wip-replaced/<sha>          the tip of a chain a new one replaced
 *
 * They stay on this machine: codecast sends no ref by these names, and none is
 * set where a remote's settings would (remoteTakesRefs). Nothing deletes one,
 * a removed worktree's included.
 *
 * A ref needs all of its history. Over a hole, git's own gc, repack and fetch
 * fail in that repository, so a chain with a piece missing gets none.
 */

import fs from "node:fs";
import path from "node:path";
import { git, gitTry, wipRef } from "./wipSnapshot.js";
import { heldReason } from "./workspace/treePolicy.js";

export const HEAD_REF_PREFIX = "refs/codecast/wip-head/";
export const REPLACED_REF_PREFIX = "refs/codecast/wip-replaced/";

export interface ChainHead {
  sha: string;
  tree: string;
  depth: number;
}

export function readHead(stateDir: string): ChainHead | null {
  try {
    const raw = fs.readFileSync(path.join(stateDir, "wip.head"), "utf8").trim().split(/\s+/);
    if (raw.length < 3) return null;
    const depth = Number(raw[2]);
    if (!/^[0-9a-f]{40}$/.test(raw[0]) || !/^[0-9a-f]{40}$/.test(raw[1]) || !Number.isFinite(depth)) return null;
    return { sha: raw[0], tree: raw[1], depth };
  } catch {
    return null;
  }
}

export function writeHead(stateDir: string, head: ChainHead): void {
  const file = path.join(stateDir, "wip.head");
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${head.sha} ${head.tree} ${head.depth}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Named outright: a stray repository inside a `.git` would otherwise answer for it. And nothing here may ask a remote.
const inDir = (gitDir: string, args: string[]) => ["-c", "protocol.allow=never", "--git-dir", gitDir, ...args];

/** What the ref names, whether that object is here or not. */
const readRef = (gitDir: string, ref: string) => gitTry(gitDir, inDir(gitDir, ["rev-parse", "--verify", "--quiet", ref]));

/**
 * rev-list that never fetches. In a partial clone other commands ask the remote
 * for an object that is missing, for many seconds, and git before 2.45 ignores
 * GIT_NO_LAZY_FETCH. `--missing` turns that off in every version.
 */
const revList = (gitDir: string, args: string[]) => gitTry(gitDir, inDir(gitDir, ["rev-list", "--missing=allow-promisor", ...args]));

const hasCommit = async (gitDir: string, sha: string) => (await revList(gitDir, ["--no-walk", sha])) === sha;

/**
 * Do a remote's settings push refs such as these with a plain `git push`
 * ("push"), or let a fetch write or prune them ("fetch")?
 */
export async function remoteTakesRefs(cwd: string, gitArgs: string[] = []): Promise<"push" | "fetch" | null> {
  const rules = ((await gitTry(cwd, [...gitArgs, "config", "--get-regexp", "^remote\\..*\\.(mirror|push|fetch)$"])) ?? "").split("\n");
  if (rules.some((l) => /\.mirror (?!false|no|off|0$)/.test(l) || /\.push \+?refs\/(?:\*|codecast)/.test(l))) return "push";
  return rules.some((l) => /\.fetch \+?[^:]*:refs\/(?:\*|codecast)/.test(l)) ? "fetch" : null;
}

/** Is everything behind `tip` here? What a partial clone has not fetched counts as here. The refs over chains are left out: one set before would vouch for its own. */
async function isWhole(gitDir: string, tip: string): Promise<boolean> {
  return (await hasCommit(gitDir, tip)) && (await revList(gitDir, [
    "--objects", "--quiet", tip,
    "--not", "--exclude=refs/codecast/kept/wip/*", "--exclude=refs/codecast/wip*", "--all",
  ])) !== null;
}

/** Why `tip` may get no ref, in words for the log, or null when it may. */
async function noRefFor(gitDir: string, tip: string, whole: boolean): Promise<string | null> {
  const taken = await remoteTakesRefs(gitDir, inDir(gitDir, []));
  if (taken) return `snapshots get no ref here: a remote of this repository ${taken === "push" ? "pushes" : "fetches onto"} every ref`;
  if (whole || (await isWhole(gitDir, tip))) return null;
  return "part of the snapshot chain is gone from git, so it gets no ref";
}

/** Keep `tip`, which a new chain replaces, under a ref of its own. Returns why it did not, for the log. Throws when git cannot write the ref. */
export async function keepReplacedTip(gitDir: string, tip: string): Promise<string | null> {
  const ref = `${REPLACED_REF_PREFIX}${tip}`;
  if ((await readRef(gitDir, ref)) === tip) return null;
  const why = await noRefFor(gitDir, tip, false);
  if (!why) await git(gitDir, inDir(gitDir, ["update-ref", "--no-deref", ref, tip]));
  return why;
}

/** One per checkout: a worktree's git dir is `<repository>/worktrees/<name>`, with a name git made fit for a ref. */
export function headRef(gitDir: string): string {
  const linked = path.basename(path.dirname(gitDir)) === "worktrees" && fs.existsSync(path.join(gitDir, "commondir"));
  return `${HEAD_REF_PREFIX}${linked ? `worktrees/${path.basename(gitDir)}` : "checkout"}`;
}

/** Git dir to the tip of its chain found with a piece missing: what is built on it need not be read again. */
const brokenAt = new Map<string, string>();

/**
 * Point the checkout's ref at its present head. `parent` is the snapshot `tip`
 * was just built on. A ref that stood on another chain (a worktree of the same
 * name, say) leaves that one kept. Returns why there is no ref, for the log;
 * never throws, because the snapshot itself is taken by then.
 */
export async function holdHead(gitDir: string, tip: string, parent?: string): Promise<string | null> {
  try {
    const ref = headRef(gitDir);
    const at = await readRef(gitDir, ref);
    if (at === tip) return null;
    const broken = brokenAt.get(gitDir);
    if (broken && (broken === tip || broken === parent)) {
      brokenAt.set(gitDir, tip);
      return null;
    }
    const why = await noRefFor(gitDir, tip, !!at && at === parent);
    if (why) {
      brokenAt.set(gitDir, tip);
      return why;
    }
    brokenAt.delete(gitDir);
    if (at && at !== parent && (await revList(gitDir, ["--max-count=1", at, "--not", tip])) !== "") await keepReplacedTip(gitDir, at);
    await git(gitDir, inDir(gitDir, ["update-ref", "--no-deref", ref, tip, at ?? "0".repeat(tip.length)]));
    return null;
  } catch (e) {
    return `the snapshot chain has no ref on its newest snapshot: ${(e as Error)?.message ?? e}`;
  }
}

/**
 * Fetch a session's snapshot from `remote` onto its own ref here; throws as git
 * does. A tip fetched before that the new one does not descend from is kept.
 * No gc of this fetch may run before that.
 */
export async function fetchWipRef(cwd: string, remote: string, conversationId: string): Promise<void> {
  const ref = wipRef(conversationId);
  const before = await gitTry(cwd, ["rev-parse", "--verify", "--quiet", ref]);
  await git(cwd, ["-c", "gc.auto=0", "fetch", "--quiet", "--force", "--no-tags", remote, `+${ref}:${ref}`]);
  if (!before || (await gitTry(cwd, ["merge-base", "--is-ancestor", before, ref])) !== null) return;
  await keepReplacedTip(await git(cwd, ["rev-parse", "--absolute-git-dir"]), before).catch(() => null);
}

/** The git dirs of the repository `root` stands in, its own and its linked worktrees', read from files alone. */
function gitDirsOf(root: string): string[] {
  try {
    const dot = path.join(root, ".git");
    let dir = fs.realpathSync(fs.statSync(dot).isDirectory() ? dot : path.resolve(root, fs.readFileSync(dot, "utf8").replace(/^gitdir: /, "").trim()));
    try { dir = fs.realpathSync(path.resolve(dir, fs.readFileSync(path.join(dir, "commondir"), "utf8").trim())); } catch {}
    let linked: string[] = [];
    try { linked = fs.readdirSync(path.join(dir, "worktrees")).map((n) => path.join(dir, "worktrees", n)); } catch {}
    return [dir, ...linked];
  } catch {
    return [];
  }
}

/**
 * Give every chain already on this machine its ref, once as the daemon starts.
 * With snapshots off, their default, nothing writes a chain again, so nothing
 * else would. `roots` are folders of this machine, checkouts or not. Takes no
 * snapshot and reads no working file: one chain at a time, with a pause after
 * each, and git only where a head file stands. A chain on this machine's
 * never-touch list (treePolicy.ts) is counted, and nothing is written for it.
 */
export async function holdExistingHeads(opts: { roots: string[]; log: (line: string) => void; pauseMs?: number }): Promise<void> {
  let held = 0;
  let untouched = 0;
  for (const gitDir of new Set(opts.roots.flatMap(gitDirsOf))) {
    const head = readHead(path.join(gitDir, "codecast"));
    if (!head) continue;
    if (heldReason(gitDir)) {
      untouched++;
      continue;
    }
    const why = (await hasCommit(gitDir, head.sha)) ? await holdHead(gitDir, head.sha) : "its last snapshot is gone from git; the next one begins a new chain";
    if (why) opts.log(`[WIP] ${path.basename(gitDir) === ".git" ? path.basename(path.dirname(gitDir)) : path.basename(gitDir)}: ${why}`);
    else held++;
    await new Promise((done) => setTimeout(done, opts.pauseMs ?? 250));
  }
  if (held) opts.log(`[WIP] ${held} snapshot chain(s) held by a ref`);
  if (untouched) opts.log(`[WIP] ${untouched} snapshot chain(s) on this machine's never-touch list, left without a new ref`);
}
