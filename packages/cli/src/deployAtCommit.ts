// A deploy's steps run in the checkout that publishes its target, which holds the env and installs its commands need.
// That checkout's files can be other than the commit the deploy sends. A shared checkout holding other sessions' edits
// is not kept level with origin and sits behind it, and a CI runner's worktree is left at whatever branch it tested
// last. Running a step there runs older or unmerged files: dp-3775, dp-3782 and dp-3789 ran a cut-cli-release.sh that
// refused while a release was in flight, where main's waits for it, and dp-5517 ran main's deploy.sh, which called a
// ci-verdict.sh the checkout did not have yet. So a step of a deploy whose commit the checkout's HEAD does not hold on
// the default branch runs in a clean worktree at that commit: the Merge station's scratch tree (mergeScratch.ts), set
// up as a workspace (its env files and install), removed when the step ends. The checkout itself is never touched.
import type { ChildProcess } from "./proc.js";
import type { Wait } from "./lineMerge.js";
import { gitTry } from "./wipSnapshot.js";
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
 * Where a deploy step runs `command`: the checkout itself when its HEAD holds `sha` on the default branch, else a clean
 * worktree at `sha`. A tree that cannot be made or set up fails the step, since the checkout's files are not the
 * commit's. A commit the checkout lacks even after a fetch leaves the checkout's own files, and `said` says so.
 */
export async function stepCheckout(
  root: string,
  sha: string,
  command: string,
  opts: { log?: (line: string) => void; tree?: (repo: string, at: string) => Promise<ScratchTree>; wait?: Wait; makeWaitMs?: number } = {},
): Promise<StepCheckout | { error: string }> {
  const here: StepCheckout = { cwd: root, said: null, release: async () => {} };
  if (FOLLOWS_THE_DEPLOY.test(command)) return here;
  const at = await standing(root, sha);
  if (at === "here") return here;
  const short = sha.slice(0, 7);
  const head = (await gitTry(root, ["rev-parse", "--short=7", "HEAD"]))?.trim() || "HEAD";
  if (at === "missing") return { ...here, said: `This checkout (at ${head}) does not hold ${short} and cannot fetch it from origin, so it runs its own copy of the command's files, which may be older.` };
  const why = at === "behind" ? `This checkout (at ${head}) is behind ${short}` : `This checkout (at ${head}) holds commits the default branch does not have`;
  const { acquiredTree, mainCheckout, sweepScratchTrees, trackStep, treeWithRetries } = await import("./workflow/mergeScratch.js");
  const { makingWithin, NoRoomToMake } = await import("./workspace/materializeSlot.js");
  const repo = mainCheckout(root);
  await sweepScratchTrees(repo).catch(() => {});
  // The tree and its setup wait for room on this machine together, for minutes at most: the deploy fails with the
  // machine's lack as its cause (NoRoomToMake) instead of sitting out its Send's timeout.
  return makingWithin(opts.makeWaitMs ?? DEPLOY_MAKE_WAIT_MS, async () => {
    const made = await treeWithRetries(() => (opts.tree ?? acquiredTree)(repo, sha), `at ${short} to run from`, (line) => opts.log?.(`${line}\n`), opts.wait);
    if ("error" in made) return { error: noRoom(made.error) ? `${made.error}. ${why}.` : `${why}, and ${made.error}` };
    try {
      await made.setup();
    } catch (err) {
      await made.release();
      const said = err instanceof Error ? err.message : String(err);
      return { error: err instanceof NoRoomToMake ? `${said}. ${why}.` : `${why}, and the worktree at ${short} could not be set up: ${said}` };
    }
    return { cwd: made.path, said: `${why}: running from a clean worktree at ${short}.`, onChild: trackStep, release: made.release };
  });
}

/** How long a deploy step waits for room on its machine to make its tree, tree and setup together. */
export const DEPLOY_MAKE_WAIT_MS = 3 * 60_000;

/** A failure that names a machine with no room to make a tree (NoRoomToMake's message), which leads the step's error. */
const noRoom = (said: string) => /^device (?:short of memory|busy):/.test(said);
