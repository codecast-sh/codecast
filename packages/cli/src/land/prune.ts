/**
 * Patches out of a worktree, and releasing a finished one without losing it.
 *
 * Before a tree goes, its whole change (base to working state, untracked
 * files and binaries included) is written to the archive with a note of where
 * it came from, its head is kept as refs/codecast/land-archive/<archive name>
 * and the patch's base as refs/codecast/land-archive-base/<archive name>. The
 * four share one name nothing else has (claimArchive). A branch's name is freed,
 * and refs/codecast/land-archive/<branch> holds the head it last had. A pruned
 * tree can come back with `git worktree add <dir> <the base ref>` and
 * `git apply` of the patch. The directory itself goes to a trash sibling
 * (workspace/trash.ts) and is deleted in the background, because unlinking a
 * worktree's node_modules takes longer than the whole scan.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";
import { execFileAsync } from "../proc.js";
import { nestedKeepReason } from "../workspace/nestedTrees.js";
import { heldReason } from "../workspace/treePolicy.js";
import { releaseTree } from "../worktreeGc.js";
import { ownCheckout } from "../worktreeLegacy.js";
import { git as gitIn, gitTry } from "../worktreeSurvey.js";
import { withWorkingIndex, type FileVerdict, type TreeReport } from "./scan.js";

export const ARCHIVE_REF_PREFIX = "refs/codecast/land-archive/";
/** Keeps the commit a patch applies to, which may be one worktreeBase wrote and no branch holds. */
export const ARCHIVE_BASE_REF_PREFIX = "refs/codecast/land-archive-base/";

export function archiveDir(): string {
  return codecastPath("land", "archive");
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    timeout: 300_000,
    maxBuffer: 1024 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
  });
  return String(stdout);
}

/**
 * The tree's change as a binary patch from its base, limited to files of the
 * given verdicts (all of them when `only` is omitted). Bytes, never text: git
 * prints a file in any encoding as it is, and decoding one that is not UTF-8
 * loses it. The flags keep a person's diff settings out of a patch that must apply.
 */
export async function treePatch(tree: TreeReport, only?: FileVerdict[]): Promise<Buffer> {
  const files = new Set(tree.files.filter((f) => !only || only.includes(f.verdict)).map((f) => f.path));
  if (files.size === 0) return Buffer.alloc(0);
  const whole = await withWorkingIndex(tree.path, async (env) => (await execFileAsync("git", ["-C", tree.path, "-c", "core.quotePath=false", "diff", "--cached", "--binary", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", tree.base], {
    encoding: "buffer", timeout: 300_000, maxBuffer: 1024 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
  })).stdout as Buffer);
  return only ? filterPatch(whole, files) : whole;
}

/** Keep the sections of a `git diff` whose path is in `files`. */
export function filterPatch(patch: Buffer, files: ReadonlySet<string>): Buffer {
  // Latin-1 gives each byte its own character and back; a path is read as the UTF-8 it is.
  return Buffer.from(patch.toString("latin1")
    .split(/(?=^diff --git )/m)
    .filter((section) => {
      const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(section);
      return !!m && files.has(Buffer.from(m[2], "latin1").toString("utf-8"));
    })
    .join(""), "latin1");
}

/** `<date>-<repo>-<tree>`: readable in a listing, and always a name git takes for a ref. Two trees can share it, so claimArchive numbers it. */
export function archiveName(tree: TreeReport, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return `${day}-${tree.repo}-${path.basename(tree.path)}`.replace(/[^A-Za-z0-9._-]+|\.{2,}/g, "-").replace(/\.(lock)?$/, "-$1");
}

/**
 * Take a name for this archive that no earlier one has: `<name>`, else `<name>-2` and on. The .json is the claim, never
 * opened over another, so a second repository of the same folder name and a prune running beside this one each get their
 * own. The refs are created only where none stand, both or neither. `release` gives the name back when the tree stays.
 */
async function claimArchive(tree: TreeReport, repoRoot: string): Promise<{ name: string; release: () => Promise<void> }> {
  const base = archiveName(tree);
  const refs = [...(tree.head ? [[ARCHIVE_REF_PREFIX, tree.head]] : []), ...(tree.files.length ? [[ARCHIVE_BASE_REF_PREFIX, tree.base]] : [])];
  if (refs.length) fs.mkdirSync(archiveDir(), { recursive: true });
  for (let n = 1; refs.length; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const patch = path.join(archiveDir(), `${name}.patch`);
    const note = path.join(archiveDir(), `${name}.json`);
    try {
      fs.writeFileSync(note, "", { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    const taken = fs.existsSync(patch) || (await Promise.all(refs.map(([prefix]) => refAt(repoRoot, `${prefix}${name}`)))).some(Boolean);
    try {
      if (!taken) await gitIn(repoRoot, ["update-ref", "--stdin"], { input: refs.map(([prefix, sha]) => `create ${prefix}${name} ${sha}\n`).join("") });
    } catch (err) {
      fs.rmSync(note, { force: true });
      throw err;
    }
    // A tree with nothing to save leaves no note: its refs hold the name from here.
    if (taken || !tree.files.length) fs.rmSync(note, { force: true });
    if (taken) continue;
    return {
      name,
      release: async () => {
        for (const [prefix, sha] of refs) await gitTry(repoRoot, ["update-ref", "-d", `${prefix}${name}`, sha]);
        if (tree.files.length) for (const file of [patch, note]) fs.rmSync(file, { force: true });
      },
    };
  }
  return { name: base, release: async () => {} };
}

/** What `ref` points at, null when there is none. */
const refAt = (repoRoot: string, ref: string) => gitTry(repoRoot, ["rev-parse", "--verify", "--quiet", ref]);

/**
 * Point the branch's archive ref at `head`, where a branch is restored from. A head it held before that no other archive
 * ref holds (archives made before each had a ref of its own) is kept as `<name>-before`. `undo` puts both back as they
 * were, for when the tree stays.
 */
async function keepBranch(repoRoot: string, branch: string, head: string, name: string): Promise<{ ref: string; undo: () => Promise<void> }> {
  const ref = `${ARCHIVE_REF_PREFIX}${branch}`;
  const before = await refAt(repoRoot, ref);
  let kept: string | null = null;
  if (before && before !== head) {
    const holders = (await gitIn(repoRoot, ["for-each-ref", "--format=%(refname)", "--points-at", before, ARCHIVE_REF_PREFIX])).split("\n").filter((r) => r && r !== ref);
    if (!holders.length) await gitIn(repoRoot, ["update-ref", (kept = `${ARCHIVE_REF_PREFIX}${name}-before`), before, ""]);
  }
  // Only from the value just read: another prune's head is never replaced unseen.
  const dropKept = async () => { if (kept) await gitTry(repoRoot, ["update-ref", "-d", kept, before!]); };
  try {
    await gitIn(repoRoot, ["update-ref", ref, head, before ?? ""]);
  } catch (err) {
    await dropKept();
    throw err;
  }
  return {
    ref,
    undo: async () => {
      // The older head goes back under the branch's name before its other ref goes, so it is never without one.
      if (before === head) return;
      await gitIn(repoRoot, before ? ["update-ref", ref, before, head] : ["update-ref", "-d", ref, head]);
      await dropKept();
    },
  };
}

/** Does the tree still hold everything its archive does: the same commit, and the same change to the byte? */
async function stillWhole(tree: TreeReport, archived: string | null): Promise<boolean> {
  if (!ownCheckout(tree.path) || await refAt(tree.path, "HEAD") !== (tree.head || null)) return false;
  return !archived || (await treePatch(tree)).equals(fs.readFileSync(archived));
}

export interface PruneResult { path: string; archived: string | null; branchRef: string | null; error?: string }

/** Archive one tree's work and release it. The caller has already decided the tree may go. */
export async function pruneTree(tree: TreeReport, repoRoot: string): Promise<PruneResult> {
  if (tree.primary) return { path: tree.path, archived: null, branchRef: null, error: "a main checkout is never pruned" };
  const held = heldReason(tree.path);
  if (held) return { path: tree.path, archived: null, branchRef: null, error: held };
  const needed = await (await import("../launchPaths.js")).launchPathKeepReason(tree.path);
  if (needed) return { path: tree.path, archived: null, branchRef: null, error: `kept: ${needed}` };
  // Asked before anything is archived; the release asks again.
  const nested = await nestedKeepReason(tree.path, repoRoot);
  if (nested) return { path: tree.path, archived: null, branchRef: null, error: nested };

  const { name, release } = await claimArchive(tree, repoRoot);
  let archived: string | null = null;
  let branchRef: string | null = null;
  let undoBranch = async () => {};
  try {
    if (tree.files.length > 0) {
      archived = path.join(archiveDir(), `${name}.patch`);
      fs.writeFileSync(archived, await treePatch(tree), { flag: "wx" });
      fs.writeFileSync(path.join(archiveDir(), `${name}.json`), JSON.stringify({
        repo: tree.repo, path: tree.path, branch: tree.branch, head: tree.head, base: tree.base,
        verdict: tree.verdict, reason: tree.reason, counts: tree.counts, owner: tree.owner,
        lastActivity: new Date(tree.lastActivity).toISOString(), prunedAt: new Date().toISOString(),
      }, null, 2));
    }
    if (tree.head) branchRef = `${ARCHIVE_REF_PREFIX}${name}`;
    if (tree.head && tree.branch) ({ ref: branchRef, undo: undoBranch } = await keepBranch(repoRoot, tree.branch, tree.head, name));
  } catch (err) {
    await release();
    throw err;
  }

  try {
    await releaseTree(repoRoot, tree.path);
  } catch (err) {
    // Still all there: the next prune archives it again, so this copy would only pile up. In any doubt it stays.
    if (await stillWhole(tree, archived).catch(() => false)) {
      await undoBranch().catch(() => {});
      await release();
    }
    throw err;
  }
  if (tree.branch) await git(repoRoot, ["branch", "-D", tree.branch]).catch(() => "");
  return { path: tree.path, archived, branchRef };
}
