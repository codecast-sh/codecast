// A deploy's steps run in the checkout that publishes its target, which holds the env and installs its commands need.
// That checkout's files can be other than the commit the deploy sends. A shared checkout holding other sessions' edits
// is not kept level with origin and sits behind it, and a CI runner's worktree is left at whatever branch it tested
// last. Running a step there runs older or unmerged files: dp-3775, dp-3782 and dp-3789 ran a cut-cli-release.sh that
// refused while a release was in flight, where main's waits for it, and dp-5517 ran main's deploy.sh, which called a
// ci-verdict.sh the checkout did not have yet. So a step of a deploy whose commit the checkout's HEAD does not hold on
// the default branch runs in a worktree at that commit. The checkout itself is never touched.
//
// The tree is the target's own, kept on the machine between its deploys (`deploy-<target>`, keptTree): made and set up
// as a workspace (its env files and install) once, then moved to each step's commit, which rewrites only the files
// that changed, and set up again only when an install input changed. A fresh tree for every step made a checkout and
// an install each time, and ten of Union's sends in a day failed waiting for room to make one on a busy machine
// (dp-5914 to dp-6201, Dec 15-16).
import * as fs from "node:fs";
import * as path from "node:path";
import type { ChildProcess } from "./proc.js";
import type { Wait } from "./lineMerge.js";
import { gitTry } from "./wipSnapshot.js";
import { acquireFileLock } from "./lockFile.js";
import type { ScratchTree } from "./workflow/mergeScratch.js";

/** Whether the checkout's HEAD holds `sha`: then its own files are at least as new as the deploy's. */
export async function headHolds(root: string, sha: string): Promise<boolean> {
  return (await gitTry(root, ["merge-base", "--is-ancestor", sha, "HEAD"])) !== null;
}

/** Whether this checkout has the commit, fetching origin once when it does not yet (a push it has not fetched). */
export async function hasCommit(root: string, sha: string): Promise<boolean> {
  const here = async () => (await gitTry(root, ["cat-file", "-e", `${sha}^{commit}`])) !== null;
  if (await here()) return true;
  await gitTry(root, ["fetch", "-q", "origin"]);
  return here();
}

/**
 * Whether HEAD is on origin's default branch, so the checkout carries no commit main lacks. A HEAD past what the
 * checkout last fetched is checked again after a fetch. A checkout with no default branch to read (no origin) is
 * judged by its HEAD alone.
 */
async function headMerged(root: string): Promise<boolean> {
  const named = (await gitTry(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]))?.trim();
  const ref = named || "origin/main";
  if ((await gitTry(root, ["rev-parse", "-q", "--verify", `${ref}^{commit}`])) === null) return true;
  const on = async () => (await gitTry(root, ["merge-base", "--is-ancestor", "HEAD", ref])) !== null;
  if (await on()) return true;
  await gitTry(root, ["fetch", "-q", "origin", ref.replace(/^origin\//, "")]);
  return on();
}

/** Where the checkout stands against the deploy's commit: `here` when its HEAD holds the commit on the default branch,
 *  `behind` when HEAD lacks it, `unmerged` when HEAD holds it but carries commits the default branch does not, and
 *  `missing` when the checkout lacks the commit even after a fetch. */
async function standing(root: string, sha: string): Promise<"here" | "behind" | "unmerged" | "missing"> {
  if (await headHolds(root, sha)) return (await headMerged(root)) ? "here" : "unmerged";
  return (await hasCommit(root, sha)) ? "behind" : "missing";
}

/**
 * Whether this checkout must read the deploy's commit rather than its own files: its HEAD does not hold the commit, or
 * holds it with commits the default branch lacks. `missing` when it lacks the commit even after a fetch, so its own
 * files are all it has, and the step says so.
 */
export async function behindCommit(root: string, sha: string): Promise<"no" | "behind" | "missing"> {
  const at = await standing(root, sha);
  return at === "here" ? "no" : at === "missing" ? "missing" : "behind";
}

/** Where a step runs its command: `cwd`; `onChild`, when the step runs in a tree, takes the command's process, which
 *  then runs in a process group of its own so a stop ends it before its tree goes; `release` once the command ends. */
export type StepCheckout = { cwd: string; said: string | null; onChild?: (child: ChildProcess) => void; release: () => Promise<void> };

/** codecast's own commands that follow a deploy (CI's verdict on it, its Actions run, its live reader): they read the
 *  deploy and its CI, never the repository's files, so no tree is made for them. Any other command may read the
 *  repository's files, a `cast` command included (`cast flow publish <file>`). */
const FOLLOWS_THE_DEPLOY = /^\s*cast\s+line\s+deploy\s+(?:ci|follow|await-live)(?:\s|$)/;

/**
 * Where a deploy step of `target` runs `command`: the checkout itself when its HEAD holds `sha` on the default branch,
 * else the target's kept tree, moved to `sha`. A tree that cannot be made or set up fails the step, since the
 * checkout's files are not the commit's. A commit the checkout lacks even after a fetch leaves the checkout's own files,
 * and `said` says so.
 */
export async function stepCheckout(
  root: string,
  sha: string,
  command: string,
  opts: { target: string; log?: (line: string) => void; tree?: (repo: string, at: string) => Promise<ScratchTree>; wait?: Wait; makeWaitMs?: number },
): Promise<StepCheckout | { error: string }> {
  const here: StepCheckout = { cwd: root, said: null, release: async () => {} };
  if (FOLLOWS_THE_DEPLOY.test(command)) return here;
  const at = await standing(root, sha);
  if (at === "here") return here;
  const short = sha.slice(0, 7);
  const head = (await gitTry(root, ["rev-parse", "--short=7", "HEAD"]))?.trim() || "HEAD";
  if (at === "missing") return { ...here, said: `This checkout (at ${head}) does not hold ${short} and cannot fetch it from origin, so it runs its own copy of the command's files, which may be older.` };
  const why = at === "behind" ? `This checkout (at ${head}) is behind ${short}` : `This checkout (at ${head}) holds commits the default branch does not have`;
  const { mainCheckout, sweepScratchTrees, trackStep, treeWithRetries } = await import("./workflow/mergeScratch.js");
  const { makingWithin, NoRoomToMake } = await import("./workspace/materializeSlot.js");
  const repo = mainCheckout(root);
  // Trees the fresh-tree-per-step path left behind.
  await sweepScratchTrees(repo).catch(() => {});
  // Making the tree and its setup wait for room on this machine together, for minutes at most: the deploy fails with
  // the machine's lack as its cause (NoRoomToMake) instead of sitting out its Send's timeout. A kept tree that only
  // moves needs no room.
  return makingWithin(opts.makeWaitMs ?? DEPLOY_MAKE_WAIT_MS, async () => {
    const made = await treeWithRetries(() => (opts.tree ?? keptTree(opts.target))(repo, sha), `at ${short} to run from`, (line) => opts.log?.(`${line}\n`), opts.wait);
    if ("error" in made) return { error: noRoom(made.error) ? `${made.error}. ${why}.` : `${why}, and ${made.error}` };
    try {
      await made.setup();
    } catch (err) {
      await made.release();
      const said = err instanceof Error ? err.message : String(err);
      return { error: err instanceof NoRoomToMake ? `${said}. ${why}.` : `${why}, and the worktree at ${short} could not be set up: ${said}` };
    }
    return { cwd: made.path, said: `${why}: running from ${path.basename(made.path)}, its worktree at ${short}.`, onChild: trackStep, release: made.release };
  });
}

/** How long a deploy step waits for room on its machine to make its tree, tree and setup together. */
export const DEPLOY_MAKE_WAIT_MS = 3 * 60_000;

/** A step holds its target's tree for as long as it runs: a gate that follows a run for hours included. */
const KEPT_TREE_STALE_MS = 6 * 3_600_000;

/** Files whose change between commits makes the kept tree run its setup again: the package managers' inputs. */
const SETUP_INPUT = /(?:^|\/)(?:package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|requirements[^/]*\.txt|uv\.lock|poetry\.lock|Pipfile\.lock|Gemfile\.lock|go\.sum|Cargo\.lock)$/;

/**
 * The target's tree on this machine (`deploy-<target>` under the checkout's worktrees), moved to `at` for one step and
 * held by it until `release`. Made and set up as a workspace the first time, when it is gone or broken, and when the
 * checkout's workspace manifest sets up differently from the one it was made with (a tree's setup runs the manifest it
 * was made with). After that a step resets it to its commit (ignored files and its install stay), copies the
 * checkout's env files over it again (a rotated key reaches the next send), and runs the setup again only when a
 * setup input differs from the commit it was last set up at, or that setup never finished. One step at a time holds a
 * tree. A second step of the target at once (a target that starts at merge sends two at a time: the next release cuts
 * while the last one finalizes) takes the target's spare tree, `deploy-<target>-2`, made the first time it is needed;
 * a third waits for the first.
 */
export function keptTree(target: string): (repo: string, at: string) => Promise<ScratchTree> {
  return async (repo, at) => {
    const base = `deploy-${target.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
    const common = (await gitTry(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))?.trim() || path.join(repo, ".git");
    const dir = path.join(common, "codecast");
    const lock = (tree: string, waitMs: number) => acquireFileLock(path.join(dir, `${tree}.lock`), { waitMs, staleMs: KEPT_TREE_STALE_MS, signals: false, describe: `the ${tree} tree`, what: `deploy step at ${at.slice(0, 7)}` });
    let name = base;
    let unlock: () => void;
    try {
      unlock = await lock(base, 0);
    } catch {
      try {
        name = `${base}-2`;
        unlock = await lock(name, 0);
      } catch {
        name = base;
        unlock = await lock(base, 60_000);
      }
    }
    const setupMark = path.join(dir, `${name}.setup`);
    const { readState } = await import("./workspace/contract.js");
    const { acquireWorkspace, healWorkspace, releaseWorkspace } = await import("./workspace/lifecycle.js");
    const { stopSteps } = await import("./workflow/mergeScratch.js");
    const onSignal = (sig: NodeJS.Signals) => {
      // A stopped step's command goes before the process does; the tree stays for the next deploy.
      void stopSteps().finally(() => { unlock(); process.exit(sig === "SIGINT" ? 130 : 143); });
    };
    const release = async () => {
      for (const sig of ["SIGTERM", "SIGINT"] as const) process.off(sig, onSignal);
      unlock();
    };
    try {
      const { resolveManifest } = await import("./workspace/resolver.js");
      const { copyFiles } = await import("./workspace/copy.js");
      const manifest = resolveManifest(repo);
      const state = readState(repo, name);
      const sameSetup = !!state && JSON.stringify(state.manifest.setup) === JSON.stringify(manifest.setup);
      const moved = sameSetup && fs.existsSync(state.path) && (await gitTry(state.path, ["reset", "-q", "--hard", at])) !== null && (await gitTry(state.path, ["clean", "-fdq"])) !== null;
      let treePath: string;
      if (moved) treePath = state.path;
      else {
        if (state) await releaseWorkspace(repo, name).catch(() => {});
        await gitTry(repo, ["branch", "-D", `codecast/${name}`]);
        fs.rmSync(setupMark, { force: true });
        const purpose = { kind: "deploy-tree" as const, pid: process.pid, started_at: Date.now() };
        treePath = (await acquireWorkspace(repo, name, { branch: `codecast/${name}`, startPoint: at, purpose, noPorts: true, skipHooks: true, skipSetup: true })).workspace.path;
      }
      copyFiles(manifest, repo, treePath, { log: () => {}, overwrite: true });
      const setUpAt = fs.existsSync(setupMark) ? fs.readFileSync(setupMark, "utf8").trim() : "";
      const changed = setUpAt ? await gitTry(repo, ["diff", "--name-only", setUpAt, at]) : null;
      let needsSetup = changed === null || changed.split("\n").some((f) => SETUP_INPUT.test(f.trim()));
      for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, onSignal);
      return {
        path: treePath,
        setup: async (again = false) => {
          if (!needsSetup && !again) return;
          fs.rmSync(setupMark, { force: true });
          await healWorkspace(repo, name);
          fs.writeFileSync(setupMark, `${at}\n`);
          needsSetup = false;
        },
        release,
      };
    } catch (err) {
      unlock();
      throw err;
    }
  };
}

/** A failure that names a machine with no room to make a tree (NoRoomToMake's message), which leads the step's error. */
const noRoom = (said: string) => /^device (?:short of memory|busy):/.test(said);
