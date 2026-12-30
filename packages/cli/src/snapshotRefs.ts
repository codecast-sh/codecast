/**
 * The refs that hold a checkout's snapshot chain (treeSnapshot.ts) in this
 * repository. The chain's head is written in a file, which git does not read:
 * without a ref, git's own clean-up may take the chain.
 *
 *   refs/codecast/wip-head/checkout           the main checkout's present chain
 *   refs/codecast/wip-head/worktrees/<name>   a linked worktree's
 *   refs/codecast/wip-replaced/<sha>          the tip of a chain a new one replaced
 *   refs/codecast/wip-incoming/<id>           a fetch under way
 *
 * They stay on this machine: codecast sends no ref by these names, and none is
 * set where a remote's settings would (remoteTakesRefs). Nothing deletes one
 * of the first three, a removed worktree's included.
 *
 * A ref needs all of its history. Over a hole, git's own gc, repack and fetch
 * fail in that repository, so a chain with a piece missing gets none.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { heldAt } from "./fetchHold.js";
import { git, gitTry, wipRef } from "./wipSnapshot.js";
import { heldReason } from "./workspace/treePolicy.js";

export const HEAD_REF_PREFIX = "refs/codecast/wip-head/";
export const REPLACED_REF_PREFIX = "refs/codecast/wip-replaced/";
const INCOMING_REF_PREFIX = "refs/codecast/wip-incoming/";
const CODECAST_REFS = "refs/codecast/";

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

/** Can a refspec's side, exact or with a `*`, name a ref under refs/codecast/? What follows the `*` is not looked at. */
function namesOurRefs(side: string): boolean {
  const star = side.indexOf("*");
  if (star < 0) return /^(?:refs\/)?codecast\//.test(side);
  const before = side.slice(0, star);
  return before.startsWith(CODECAST_REFS) || CODECAST_REFS.startsWith(before);
}

/**
 * Do a remote's settings push refs such as these with a plain `git push`
 * ("push"), or let a fetch write or prune them ("fetch")? Settings git cannot
 * read as a yes or no count as a yes.
 */
export async function remoteTakesRefs(cwd: string, gitArgs: string[] = []): Promise<"push" | "fetch" | null> {
  // With -z a key without a value, true to git, has no line break after it.
  const rules = ((await gitTry(cwd, [...gitArgs, "config", "-z", "--get-regexp", "^remote\\..*\\.(mirror|push|fetch)$"])) ?? "").split("\0")
    .map((rule) => ({ kind: rule.split("\n")[0]!.split(".").pop(), spec: rule.split("\n")[1] ?? "" }));
  if (rules.some((r) => r.kind === "mirror")) {
    const mirrors = await gitTry(cwd, [...gitArgs, "config", "--type=bool", "--get-regexp", "^remote\\..*\\.mirror$"]);
    if (mirrors === null || lastOfEach(mirrors).some((value) => value === "true")) return "push";
  }
  const sides = (r: { spec: string }) => r.spec.replace(/^\+/, "").split(":");
  if (rules.some((r) => r.kind === "push" && namesOurRefs(sides(r)[0]!))) return "push";
  return rules.some((r) => r.kind === "fetch" && namesOurRefs(sides(r)[1] ?? "")) ? "fetch" : null;
}

/** The value git goes by for each key of a `--get-regexp` listing: its last. */
function lastOfEach(listing: string): string[] {
  return [...new Map(listing.split("\n").map((l) => [l.slice(0, l.lastIndexOf(" ")), l.slice(l.lastIndexOf(" ") + 1)])).values()];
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
 *
 * The fetch lands on a ref of its own, so the session's stays on the old chain
 * until one update moves it and keeps the old tip together: when either cannot
 * be written, or another fetch moved the ref meanwhile, neither is. In a held
 * repository (fetchHold.ts) nothing moves either where the old tip may have no ref.
 */
export async function fetchWipRef(cwd: string, remote: string, conversationId: string): Promise<void> {
  const ref = wipRef(conversationId);
  const incoming = `${INCOMING_REF_PREFIX}${randomUUID()}`;
  const gitDir = await git(cwd, ["rev-parse", "--absolute-git-dir"]);
  try {
    await git(cwd, ["-c", "gc.auto=0", "fetch", "--quiet", "--force", "--no-tags", remote, `+${ref}:${incoming}`]);
    const tip = (await readRef(gitDir, incoming))!;
    for (let tries = 1; ; tries++) {
      const before = await readRef(gitDir, ref);
      if (before === tip) return;
      const grew = !before || (await gitTry(cwd, ["merge-base", "--is-ancestor", before, tip])) !== null;
      const noRef = grew ? null : await noRefFor(gitDir, before, false);
      // Where the old tip may have no ref, the session's moves on without it, but never in a held repository.
      const held = noRef && (await heldAt(cwd));
      if (held) throw new Error(`${held}, and the snapshot this fetch would replace cannot be kept: ${noRef}`);
      const keep = !grew && !noRef;
      const moves = [...(keep ? [`update ${REPLACED_REF_PREFIX}${before} ${before}`] : []), `update ${ref} ${tip} ${before ?? "0".repeat(tip.length)}`];
      try {
        await git(gitDir, inDir(gitDir, ["update-ref", "--no-deref", "--stdin"]), undefined, `${moves.join("\n")}\n`);
        return;
      } catch (e) {
        if (tries === 3 || (await readRef(gitDir, ref)) === before) throw e;
      }
    }
  } finally {
    await gitTry(gitDir, inDir(gitDir, ["update-ref", "-d", incoming]));
  }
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
