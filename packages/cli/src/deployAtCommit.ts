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
import { execFileAsync, spawn, type ChildProcess } from "./proc.js";
import type { Wait } from "./lineMerge.js";
import { gitTry } from "./wipSnapshot.js";
import { fetchRemote, waitAtMost, FETCH_LIMIT_MS } from "./gitFetch.js";
import { gitRead } from "./gitRead.js";
import { acquireFileLock, LockWaitError } from "./lockFile.js";
import type { ScratchTree } from "./workflow/mergeScratch.js";
import type { PersistedWorkspaceState } from "./workspace/contract.js";
import type { WorkspaceManifest } from "./workspace/types.js";

/** Whether the checkout's HEAD holds `sha`: then its own files are at least as new as the deploy's. */
export async function headHolds(root: string, sha: string): Promise<boolean> {
  return (await gitTry(root, ["merge-base", "--is-ancestor", sha, "HEAD"])) !== null;
}

/** Origin's default branch as this checkout tracks it (`origin/main`). */
async function defaultRef(root: string): Promise<string> {
  return (await gitTry(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]))?.trim() || "origin/main";
}

/** Fetch the default branch alone. Keep the wait timer alive for the fetch's full budget; fetchRemote itself ends silent transfers. */
const fetchDefault = (root: string, ref: string) => waitAtMost(fetchRemote(root, ["-q", "origin", ref.replace(/^origin\//, "")]), FETCH_LIMIT_MS);

/** Whether this checkout has the commit, fetching when it does not yet (a push it has not fetched). A deploy's commit is
 * on the default branch, so that is fetched first: every branch of a repository with thousands held Union's sends for
 * up to 84s. The rest is fetched only when origin answered and the commit is still missing. */
export async function hasCommit(root: string, sha: string): Promise<boolean> {
  const here = async () => (await gitTry(root, ["cat-file", "-e", `${sha}^{commit}`])) !== null;
  if (await here()) return true;
  const got = await fetchDefault(root, await defaultRef(root));
  if (await here()) return true;
  if (!got || got.timedOut) return false;
  await waitAtMost(fetchRemote(root, ["-q", "origin"]), FETCH_LIMIT_MS);
  return here();
}

/**
 * Whether HEAD is on origin's default branch, so the checkout carries no commit main lacks. A HEAD past what the
 * checkout last fetched is checked again after a fetch. A checkout with no default branch to read (no origin) is
 * judged by its HEAD alone.
 */
async function headMerged(root: string): Promise<boolean> {
  const ref = await defaultRef(root);
  if ((await gitTry(root, ["rev-parse", "-q", "--verify", `${ref}^{commit}`])) === null) return true;
  const on = async () => (await gitTry(root, ["merge-base", "--is-ancestor", "HEAD", ref])) !== null;
  if (await on()) return true;
  await fetchDefault(root, ref);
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
 * and `said` says so. Send sets requireCommit to refuse that fallback before publication.
 */
export async function stepCheckout(
  root: string,
  sha: string,
  command: string,
  opts: { target: string; requireCommit?: boolean; log?: (line: string) => void; tree?: (repo: string, at: string) => Promise<ScratchTree>; wait?: Wait; makeWaitMs?: number },
): Promise<StepCheckout | { error: string }> {
  const here: StepCheckout = { cwd: root, said: null, release: async () => {} };
  if (FOLLOWS_THE_DEPLOY.test(command)) return here;
  const at = await standing(root, sha);
  if (at === "here") return here;
  const short = sha.slice(0, 7);
  const head = (await gitTry(root, ["rev-parse", "--short=7", "HEAD"]))?.trim() || "HEAD";
  if (at === "missing" && opts.requireCommit) return { error: `device cannot fetch commit: this checkout does not hold ${short} and origin did not provide it; nothing was sent` };
  if (at === "missing") return { ...here, said: `This checkout (at ${head}) does not hold ${short} and cannot fetch it from origin, so it runs its own copy of the command's files, which may be older.` };
  const why = at === "behind" ? `This checkout (at ${head}) is behind ${short}` : `This checkout (at ${head}) holds commits the default branch does not have`;
  const { mainCheckout, trackStep, treeWithRetries } = await import("./workflow/mergeScratch.js");
  const { makingWithin, NoRoomToMake } = await import("./workspace/materializeSlot.js");
  const repo = mainCheckout(root);
  // Making the tree and its setup wait for room on this machine together, for minutes at most: the deploy fails with
  // the machine's lack as its cause (NoRoomToMake) instead of sitting out its Send's timeout. A kept tree that only
  // moves needs no room.
  return makingWithin(opts.makeWaitMs ?? DEPLOY_MAKE_WAIT_MS, async () => {
    const made = await treeWithRetries(() => (opts.tree ?? keptTree(opts.target, (line) => opts.log?.(`${line}\n`)))(repo, sha), `at ${short} to run from`, (line) => opts.log?.(`${line}\n`), opts.wait);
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

/** The target's n-th kept tree: `deploy-<target>`, then `deploy-<target>-2`, … */
const keptName = (target: string, n: number) => `deploy-${target.toLowerCase().replace(/[^a-z0-9]+/g, "-")}${n === 1 ? "" : `-${n}`}`;

/** What git prints for `args` in `cwd`, or null when it gives no clear answer: it fails, or says anything on stderr. */
async function gitClear(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    return String(stderr).trim() ? null : String(stdout).trim();
  } catch {
    return null;
  }
}

/** A kept tree as its name says it, and what the deploy step keeps beside the repository about it rather than in the tree. */
type KeptName = { branch: string; tree: string; state: PersistedWorkspaceState | null; headFile: string };

/**
 * Why a held machine's step may not use a kept tree: null when it left the tree itself, clean and at the
 * commit it recorded, or when nothing has the name yet. Nobody can say from here what any other tree holds.
 */
async function notLeftByUs(repo: string, at: KeptName, setup: WorkspaceManifest["setup"]): Promise<string | null> {
  const { branch, tree, state } = at;
  const { ownCheckout } = await import("./worktreeLegacy.js");
  const { realSpelling } = await import("./workspace/treePolicy.js");
  const branches = await gitClear(repo, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`]);
  const listed = await gitClear(repo, ["worktree", "list", "--porcelain"]);
  // No name can be told free then, so the step fails here rather than try one after another.
  if (branches === null || listed === null) throw new Error(`git gives no clear answer about the branches and worktrees of ${repo}, so the deploy step cannot tell which tree it may use on this machine`);
  // lstat: a link that leads nowhere has the name too.
  const there = fs.lstatSync(tree, { throwIfNoEntry: false }) !== undefined;
  if (!state) {
    if (there) return "there is no workspace record of it";
    if (branches) return "its branch exists";
    if (listed.split("\n").includes(`worktree ${realSpelling(tree)}`)) return "git still lists a worktree there";
    return null;
  }
  if (!there) return "its folder is gone";
  if (!ownCheckout(tree)) return "it is no checkout of its own";
  // Its links into the checkout were made from the old list, and a setup makes no links.
  if (JSON.stringify(state.manifest.setup.share) !== JSON.stringify(setup.share)) return "it was made with another list of shared folders";
  // The step writes what the list names over what is there, and git shows no ignored file: a name new on the list may be somebody's file here.
  if (JSON.stringify(state.manifest.setup.copy) !== JSON.stringify(setup.copy)) return "it was made with another list of files to copy";
  // A path that starts from a tracked file now may still hold the main checkout's own here.
  if (JSON.stringify(state.manifest.setup.starter) !== JSON.stringify(setup.starter)) return "it was made with another list of starter files";
  const left = fs.existsSync(at.headFile) ? fs.readFileSync(at.headFile, "utf8").trim() : "";
  if (!left) return "the deploy step has no record of it";
  if ((await gitClear(tree, ["status", "--porcelain", "--untracked-files=all"])) === null) return "git gives no clear answer about it";
  const { uncommittedPaths } = await import("./workspace/destroyGuard.js");
  const paths = await uncommittedPaths(tree, setup.share).catch(() => null);
  if (paths === null) return "git gives no clear answer about it";
  if (paths.length) return "it holds files that are not committed";
  // Read last, so a commit made while the files were read is seen.
  if ((await gitClear(tree, ["symbolic-ref", "HEAD"])) !== `refs/heads/${branch}`) return "it is not on the branch the deploy step left it on";
  if ((await gitClear(tree, ["rev-parse", "HEAD"])) !== left) return "it is not at the commit the deploy step left it at";
  return null;
}

/**
 * The target's tree on this machine (`deploy-<target>` under the checkout's worktrees), moved to `at` for one step and
 * held by it until `release`. Made and set up as a workspace the first time, when it is gone or broken, and when the
 * checkout's workspace manifest sets up differently from the one it was made with (a tree's setup runs the manifest it
 * was made with). After that a step resets it to its commit (ignored files and its install stay), copies the
 * checkout's env files over it again (a rotated key reaches the next send), and runs the setup again only when a
 * setup input differs from the commit it was last set up at, or that setup never finished. One step at a time holds it:
 * a step that still finds it held after `busyMs` takes the next name (`deploy-<target>-2`), as the CLI's next cut does
 * while the Mac's step for the one before it waits for Linux to publish.
 *
 * Where the never-touch list covers the tree (treePolicy.ts), the step removes nothing: a tree it did not leave itself,
 * clean and at the commit it recorded, stays as it is and is named, and the step takes the next name
 * (`deploy-<target>-2`, -3, …) by the same test. One it did leave moves to `at` by a checkout that gives up rather than
 * write over a file; made with other setup commands, it takes today's and runs them, since a new tree for each change of
 * the manifest would stay for as long as the hold does. Another list of files to copy or folders to share takes the
 * next name.
 */
export function keptTree(target: string, log: (line: string) => void = () => {}, busyMs = 10_000): (repo: string, at: string) => Promise<ScratchTree> {
  return async (repo, at) => {
    let strict = false;
    for (let n = 1; ; n++) {
      const name = keptName(target, n);
      const got = await takeKeptTree(repo, at, name, strict, busyMs);
      if ("busy" in got) {
        log(`Another deploy step is in ${name}, so this one takes ${keptName(target, n + 1)}.`);
        continue;
      }
      if (!("left" in got)) return got;
      // Only a held name is left alone, and every name after it is judged as strictly.
      strict = true;
      log(`The deploy step left its kept tree ${name} alone: ${got.left}.`);
    }
  };
}

/**
 * Read the target's kept trees from disk while the deploy fetches its commit, for a checkout whose HEAD lacks it. A step
 * checks and moves such a tree, and on a busy machine whose disk cache lost its files that took up to 97s after the
 * fetch (dp-10577). Reads only, takes no lock of git's, and nothing waits for it. Returns the trees it reads.
 */
export async function warmKeptTrees(root: string, target: string, sha: string | null): Promise<string[]> {
  if (!sha || (await headHolds(root, sha))) return [];
  const { mainCheckout } = await import("./workflow/mergeScratch.js");
  const { WORKTREES_DIR } = await import("./workspace/trash.js");
  const repo = mainCheckout(root);
  const trees: string[] = [];
  for (let n = 1; ; n++) {
    const name = keptName(target, n);
    const tree = path.join(repo, WORKTREES_DIR, name);
    if (!fs.existsSync(tree)) break;
    // One with no record is not the step's to use.
    if (fs.existsSync(path.join(repo, ".git", "codecast", `${name}.head`))) trees.push(tree);
  }
  for (const tree of trees) {
    const child = spawn("git", ["--no-optional-locks", "-C", tree, "status", "--porcelain", "--untracked-files=all"], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  }
  return trees;
}

/** The kept tree `name` at `at`, why a held machine's step leaves it alone, or `busy` when another step is in it past
 *  `busyMs`. `strict`: judge it as held in any case. */
async function takeKeptTree(repo: string, at: string, name: string, strict: boolean, busyMs: number): Promise<ScratchTree | { left: string } | { busy: true }> {
  const branch = `codecast/${name}`;
  const common = (await gitTry(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))?.trim() || path.join(repo, ".git");
  const dir = path.join(common, "codecast");
  const setupMark = path.join(dir, `${name}.setup`);
  // The commit a step left the tree at, which setupMark is not: that one names the commit of the last setup.
  const headFile = path.join(dir, `${name}.head`);
  const unlock = await acquireFileLock(path.join(dir, `${name}.lock`), { waitMs: busyMs, staleMs: KEPT_TREE_STALE_MS, signals: false, describe: `the ${name} tree`, what: `deploy step at ${at.slice(0, 7)}` })
    .catch((err) => { if (err instanceof LockWaitError && err.state === "held") return null; throw err; });
  if (!unlock) return { busy: true };
  const { readState, writeState } = await import("./workspace/contract.js");
  const { acquireWorkspace, healWorkspace, releaseWorkspace } = await import("./workspace/lifecycle.js");
  const { WORKTREES_DIR } = await import("./workspace/trash.js");
  const { heldReason } = await import("./workspace/treePolicy.js");
  const { ownCheckout } = await import("./worktreeLegacy.js");
  const { stopSteps } = await import("./workflow/mergeScratch.js");
  const onSignal = (sig: NodeJS.Signals) => {
    // A stopped step's command goes before the process does; the tree stays for the next deploy.
    void stopSteps().finally(() => { unlock(); process.exit(sig === "SIGINT" ? 130 : 143); });
  };
  let treePath = "";
  const release = async () => {
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.off(sig, onSignal);
    try {
      // The step's command may have moved the tree. Only a commit origin has now becomes the record (remoteNow.ts): one
      // that is nowhere else must not read as left by the step, or a held machine's next step would move the branch off it.
      const head = await gitClear(treePath, ["rev-parse", "HEAD"]);
      if (head && head !== at) {
        const { reachedBy, remotesNow } = await import("./remoteNow.js");
        const now = await remotesNow(treePath, { remotes: ["origin"] });
        if (!("failed" in now) && (await reachedBy(treePath, head, now.tips))) fs.writeFileSync(headFile, `${head}\n`);
      }
    } catch { /* the older record stands, so a held machine's next step leaves the tree alone */ }
    unlock();
  };
  try {
    const { resolveManifest } = await import("./workspace/resolver.js");
    const { copyFiles } = await import("./workspace/copy.js");
    const { keptTreeStarters } = await import("./workspace/keptStarters.js");
    const manifest = resolveManifest(repo);
    const state = readState(repo, name);
    const sameSetup = !!state && JSON.stringify(state.manifest.setup) === JSON.stringify(manifest.setup);
    const tree = state?.path ?? path.join(repo, WORKTREES_DIR, name);
    const held = strict || heldReason(tree) !== null;
    const leave = (left: string) => { unlock(); return { left }; };
    let moved: boolean;
    if (held) {
      const left = await notLeftByUs(repo, { branch, tree, state, headFile }, manifest.setup);
      if (left) return leave(left);
      moved = !!state;
      // No --force and no clean: git looks at each file it writes once more and gives up where one was changed since, or
      // where an untracked or ignored one is in the way. No hook of the repository runs, as none does on a reset.
      if (state && (await gitTry(state.path, ["-c", "core.hooksPath=/dev/null", "checkout", "-q", "--no-overwrite-ignore", "-B", branch, at])) === null) return leave("git could not move it");
      if (state && !sameSetup) {
        // The mark goes first: a step that ends here leaves a tree whose setup is still to run.
        fs.rmSync(setupMark, { force: true });
        writeState(repo, { ...state, manifest: { ...state.manifest, setup: manifest.setup }, updatedAt: new Date().toISOString() });
      }
    } else {
      // One that lost its .git link is made again: the reset would land on the checkout around it.
      moved = sameSetup && ownCheckout(state.path) && (await gitTry(state.path, ["reset", "-q", "--hard", at])) !== null && (await gitTry(state.path, ["clean", "-fdq"])) !== null;
    }
    if (moved) treePath = state!.path;
    else {
      if (!held) {
        if (state) await releaseWorkspace(repo, name).catch(() => {});
        await gitTry(repo, ["branch", "-D", branch]);
      }
      fs.rmSync(setupMark, { force: true });
      fs.rmSync(headFile, { force: true });
      const purpose = { kind: "deploy-tree" as const, pid: process.pid, started_at: Date.now() };
      treePath = (await acquireWorkspace(repo, name, { branch, startPoint: at, purpose, noPorts: true, skipHooks: true, skipSetup: true, despiteDiskHold: true })).workspace.path;
    }
    fs.writeFileSync(headFile, `${at}\n`);
    for (const file of copyFiles(manifest, repo, treePath, { log: () => {}, overwrite: true }).held) console.error(file.message);
    // A kept tree was ready: a link a hook left at a starter path refuses the deploy (cast ws starter replaces it).
    // One the step wrote itself is written again from this commit.
    keptTreeStarters(manifest, repo, treePath, name, { moved, record: path.join(dir, `${name}.starters`) });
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
}

/** A failure that names a machine with no room to make a tree (NoRoomToMake's message), which leads the step's error. */
const noRoom = (said: string) => /^device (?:short of memory|busy):/.test(said);
