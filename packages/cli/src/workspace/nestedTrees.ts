/**
 * What the worktrees inside a worktree hold. They stand under folders git ignores, so an outer tree reads as clean
 * whatever they hold, and removing it takes them along. Every removal nobody asked for by name goes through here
 * (worktreeGc.ts releaseTree, lifecycle.ts releaseWorkspace, land/prune.ts); `cast ws destroy` has a stricter rule of its
 * own (destroyGuard.ts), which refuses for any worktree inside and names it.
 *
 * One that holds something keeps the outer tree. One with nothing to lose goes with it, or a leftover would keep the
 * outer tree on disk for good.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileAsync } from "../proc.js";
import { NESTED_TREE_ROOTS } from "./destroyGuard.js";
import { TRASH_PREFIX } from "./trash.js";

const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const firstLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 160);

/**
 * `git worktree list` of the repository. Git fails the whole listing when another release takes a tree off its list while
 * it reads ("Invalid path"), so a failure is asked again before it counts as no answer.
 */
async function listWorktrees(repoRoot: string): Promise<string> {
  for (let tries = 1; ; tries++) {
    try {
      return String((await execFileAsync("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 })).stdout);
    } catch (err) {
      if (tries === 3) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/**
 * Every checkout inside `tree`, at any depth: what git lists, and each folder in a place trees are kept. Its trash is
 * not one. Git is asked from `repoRoot`, which answers for a `tree` whose own .git is broken: such a tree is released
 * so it can be made again.
 */
async function nestedTrees(tree: string, repoRoot: string): Promise<string[]> {
  const root = real(tree);
  const found = new Set((await listWorktrees(repoRoot)).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length))
    .filter((p) => p.startsWith(`${root}/`) && !p.slice(root.length).includes(`/${TRASH_PREFIX}`) && fs.existsSync(p)));
  const look = (dir: string) => {
    for (const kept of NESTED_TREE_ROOTS) {
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(path.join(dir, kept), { withFileTypes: true }); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(TRASH_PREFIX)) continue;
        const at = path.join(dir, kept, e.name);
        found.add(at);
        look(at);
      }
    }
  };
  look(root);
  return [...found].sort();
}

/** Why one of them keeps the tree around it, or null when it has nothing to lose. */
async function keeps(tree: string, repoRoot: string, cwds: string[] | null): Promise<string | null> {
  const { contentKeepReason, lockHolds, treeLock } = await import("../worktreeGc.js");
  const dotGit = fs.lstatSync(path.join(tree, ".git"), { throwIfNoEntry: false });
  // Without its own .git, git answers there for the tree around it.
  if (!dotGit) return fs.readdirSync(tree).length ? "it has files and is no git worktree" : null;
  if (!dotGit.isFile()) return "it is a repository of its own";
  const lock = treeLock(tree);
  if (lock !== null && lockHolds(lock)) return `locked${lock ? `: ${lock}` : ""}`;
  if (!cwds) return "could not read which processes sit in it";
  if (cwds.some((c) => c === tree || c.startsWith(`${tree}/`))) return "a running process sits in it";
  return contentKeepReason(tree, repoRoot);
}

/** Why the worktrees inside `tree` keep it, naming the first that does, or null. A question git cannot answer keeps it. */
export async function nestedKeepReason(tree: string, repoRoot: string): Promise<string | null> {
  if (!fs.existsSync(tree)) return null;
  let nested: string[];
  try {
    nested = await nestedTrees(tree, repoRoot);
  } catch (err) {
    return `could not list the worktrees inside it: ${firstLine(err)}`;
  }
  if (!nested.length) return null;
  const cwds = await (await import("../land/scan.js")).readProcessCwds().catch(() => null);
  for (const inner of nested) {
    const why = await keeps(inner, repoRoot, cwds).catch((err) => `could not tell what it holds: ${firstLine(err)}`);
    if (why) return `${path.relative(real(tree), inner)} inside it stays: ${why}`;
  }
  return null;
}

/**
 * Throw when a worktree inside `tree` keeps it, before anything of it changes. Those that go with it are unlocked: a
 * lock left by a dead process would keep git listing the tree, and its branch checked out, after its files are gone.
 */
export async function refuseNested(tree: string, repoRoot: string): Promise<void> {
  const why = await nestedKeepReason(tree, repoRoot);
  if (why) throw new Error(`${path.basename(tree)} is kept: ${why}`);
  if (!fs.existsSync(tree)) return;
  const { treeLock } = await import("../worktreeGc.js");
  for (const inner of await nestedTrees(tree, repoRoot)) {
    if (treeLock(inner) !== null) await execFileAsync("git", ["-C", inner, "worktree", "unlock", inner], { encoding: "utf-8" });
  }
}
