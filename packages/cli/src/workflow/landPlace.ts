// The checkout a landing (mergeStation.ts) and a deploy step (deployAtCommit.ts) work in on this machine: one of a few
// fixed workspaces of the repository, land-place-1, land-place-2 and so on, used again from one landing to the next
// instead of a new copy each time (ct-120121). Each is a workspace of the repository's main checkout, so two
// repositories or two machines never share one.
//
// Beside the repository, in <git common dir>/codecast/land-scratch, the tool keeps for each place the commit it left it
// at (<name>.head, one line) and who uses it now (<name>.lock/pid), as Local CI keeps its own (local_ci.sh
// open_scratch), and which env files it copied in (<name>.copied). A place is used again only when the tool made it, left it clean at that recorded commit, the commit is
// on origin, and no process works in it. Any other stays exactly where it is, said in one line, and the next number is
// taken: nothing here overwrites or removes a checkout it did not leave clean itself. The workspaces of other names
// (merge-scratch-*, deploy-* and everything else) are never read or touched.

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "../proc.js";
import { defaultExec } from "../lineMerge.js";
import type { WorkspaceManifest } from "../workspace/types.js";
import { LOCKFILES } from "../workspace/installStamp.js";
import { readGenerators, writtenBy } from "./generatedFiles.js";
import { holderGone, releaseOnSignal, startedAt, type ScratchTree } from "./mergeScratch.js";

export const LAND_PLACE_PREFIX = "land-place-";
/** A lock folder with no pid in it: its maker died between making it and writing the pid. After this long it is
 *  taken as left by an interrupted landing. */
export const UNNAMED_LOCK_STALE_MS = 5 * 60_000;
/** How many numbers are tried before the landing gives up: each one left behind is named in the error. */
const MAX_PLACES = 20;
/** What git leaves in a worktree's admin folder while a command of its own is unfinished. */
const OPEN_GIT_WORK = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "index.lock"];

const git = (cwd: string, ...args: string[]) => defaultExec("git", ["-c", "core.hooksPath=/dev/null", ...args], cwd);
const short = (sha: string) => sha.slice(0, 10);
const tail = (text: string) => text.trim().split("\n").pop() ?? "";

/** Where the tool keeps its records of the places, beside the repository and shared by its worktrees. */
export function placeRecords(repo: string): string {
  const common = git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim() || path.join(repo, ".git");
  return path.join(common, "codecast", "land-scratch");
}

const readText = (file: string): string | null => { try { return fs.readFileSync(file, "utf-8").trim(); } catch { return null; } };
const ageOf = (file: string): number => { try { return Date.now() - fs.statSync(file).mtimeMs; } catch { return 0; } };
function writeRecord(file: string, text: string): void {
  fs.writeFileSync(`${file}.new`, `${text}\n`);
  fs.renameSync(`${file}.new`, file);
}

export type PlaceLock = { release: () => void } | { heldBy: string };

/**
 * One landing at a time uses a place. The lock is a folder (made once, atomically) with the holder's pid and start time
 * in `pid`. A holder that is gone, or a folder with no pid older than UNNAMED_LOCK_STALE_MS, is taken over under a claim
 * folder inside it, which only one waiter can make; a claim whose maker died is cleared once that old. A lock that is
 * held is never waited on: the caller goes to the next place.
 */
export function takePlaceLock(lock: string, staleMs = UNNAMED_LOCK_STALE_MS): PlaceLock {
  const pidFile = path.join(lock, "pid");
  const me = `${process.pid} ${startedAt(process.pid)}`.trim();
  try {
    fs.mkdirSync(lock);
  } catch (err: any) {
    if (err?.code !== "EEXIST") throw err;
    const seen = readText(pidFile) ?? "";
    const gone = seen ? holderGone(seen, pidFile) : ageOf(lock) > staleMs;
    if (!gone) return { heldBy: seen ? `pid ${seen.split(" ")[0]}` : "a landing that has not written its pid yet" };
    const claim = path.join(lock, `after-${(seen || "none").replace(/[^0-9A-Za-z]+/g, "-")}`);
    try {
      fs.mkdirSync(claim);
    } catch {
      if (ageOf(claim) > staleMs) { try { fs.rmdirSync(claim); } catch {} }
      return { heldBy: "another landing taking it over" };
    }
    if ((readText(pidFile) ?? "") !== seen) return { heldBy: "another landing that took it over" };
  }
  fs.writeFileSync(pidFile, me);
  return { release: () => { if (readText(pidFile) === me) fs.rmSync(lock, { recursive: true, force: true }); } };
}

/** Whether any process has its working folder in `tree`; true too when no process could be read. */
export function processWorksIn(tree: string): boolean {
  let real: string;
  try { real = fs.realpathSync(tree); } catch { return false; }
  const inside = (p: string) => p === real || p.startsWith(`${real}/`);
  if (fs.existsSync("/proc/self/cwd")) {
    let read = 0;
    for (const e of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(e)) continue;
      try { const cwd = fs.readlinkSync(`/proc/${e}/cwd`); read++; if (inside(cwd)) return true; } catch {}
    }
    return read === 0;
  }
  const r = spawnSync("lsof", ["-w", "-a", "-d", "cwd", "-Fn"], { encoding: "utf-8" });
  const cwds = String(r.stdout ?? "").split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));
  return !cwds.length || cwds.some(inside);
}

const openGitWork = (tree: string): string | undefined => {
  const admin = git(tree, "rev-parse", "--path-format=absolute", "--git-dir").stdout.trim();
  return admin ? OPEN_GIT_WORK.find((f) => fs.existsSync(path.join(admin, f))) : "no git folder";
};
const onOrigin = (tree: string, sha: string) => !!git(tree, "for-each-ref", "--count=1", "--contains", sha, "--format=%(refname)", "refs/remotes/origin/").stdout.trim();
const isOwnCheckout = (tree: string) => {
  try { return fs.realpathSync(git(tree, "rev-parse", "--show-toplevel").stdout.trim() || "/nonexistent") === fs.realpathSync(tree); } catch { return false; }
};

/** Why the place at `tree` is not used again, or null when it may be: what is checked before the tool moves it. */
export function whyLeft(tree: string, recorded: string | null, worksIn: (tree: string) => boolean = processWorksIn): string | null {
  if (!fs.existsSync(tree)) return "its folder is not there";
  if (!isOwnCheckout(tree)) return "it is not a checkout of its own";
  const open = openGitWork(tree);
  if (open) return `git has work open there (${open})`;
  const status = git(tree, "status", "--porcelain", "--untracked-files=all");
  if (status.status !== 0) return `git could not read it: ${tail(status.stderr)}`;
  if (status.stdout.trim()) return "it holds files that are not committed";
  if (!recorded) return "the landing has no record of it";
  const head = git(tree, "rev-parse", "HEAD").stdout.trim();
  if (head !== recorded) return `it is at ${short(head)}, not at ${short(recorded)} where the landing left it`;
  if (!onOrigin(tree, head)) return `its commit ${short(head)} is not on origin`;
  if (worksIn(tree)) return "a process works in it";
  return null;
}

export type LandPlaceOptions = {
  log?: (line: string) => void;
  /** Where a place is left when what it holds at the end is not on origin: the default branch on origin. */
  park?: string;
  /** The workspace's own setup the first time a place is set up (tests stand in for it). */
  heal?: (repo: string, name: string) => Promise<unknown>;
  /** Makes the workspace of a new place (tests stand in for it). */
  acquire?: typeof import("../workspace/lifecycle.js").acquireWorkspace;
  worksIn?: (tree: string) => boolean;
};

/**
 * A place of this repository with `at` checked out, off any branch, held by this process until `release`: the first of
 * land-place-1, land-place-2, ... that the tool may use again (whyLeft), or the first name no workspace, branch or
 * folder has yet, made here. `setup` makes the workspace's env files what the main checkout holds now, and installs
 * unless the place's last install finished and read what an install reads now. `release` puts back the tracked files its
 * own generators and installs write (ownOutput), leaves it on a commit origin has, and records that commit; a place
 * left with anything else in it is not used again.
 */
export function landPlace(opts: LandPlaceOptions = {}): (repo: string, at: string) => Promise<ScratchTree> {
  const log = opts.log ?? (() => {});
  const worksIn = opts.worksIn ?? processWorksIn;
  return async (repo, at) => {
    const records = placeRecords(repo);
    fs.mkdirSync(records, { recursive: true });
    const passed: string[] = [];
    for (let n = 1; n <= MAX_PLACES; n++) {
      const name = `${LAND_PLACE_PREFIX}${n}`;
      const lock = takePlaceLock(path.join(records, `${name}.lock`));
      if ("heldBy" in lock) { passed.push(`${name} is in use by ${lock.heldBy}`); continue; }
      try {
        const opened = await openPlace(repo, name, at, records, worksIn, opts.acquire);
        if ("why" in opened) {
          log(`left the land place ${name} where it is: ${opened.why}`);
          passed.push(`${name}: ${opened.why}`);
          lock.release();
          continue;
        }
        return heldPlace(repo, name, opened, records, lock.release, { ...opts, log });
      } catch (err) {
        lock.release();
        throw err;
      }
    }
    throw new Error(`no land place could be used or made: ${passed.join("; ")}`);
  };
}

type Opened = { tree: string; from: string | null };

async function openPlace(repo: string, name: string, at: string, records: string, worksIn: (tree: string) => boolean, acquire?: LandPlaceOptions["acquire"]): Promise<Opened | { why: string }> {
  const { readState } = await import("../workspace/contract.js");
  const headFile = path.join(records, `${name}.head`);
  const state = readState(repo, name);
  if (state) {
    if (state.purpose?.kind !== "land-place") return { why: "the tool did not make it" };
    const why = whyLeft(state.path, readText(headFile), worksIn);
    if (why) return { why };
    const from = git(state.path, "rev-parse", "HEAD").stdout.trim();
    const moved = git(state.path, "checkout", "-q", "--detach", at);
    if (moved.status !== 0) return { why: `git could not move it to ${short(at)}: ${tail(moved.stderr)}` };
    writeRecord(headFile, git(state.path, "rev-parse", "HEAD").stdout.trim());
    return { tree: state.path, from };
  }
  // A free name: no workspace, no branch and no folder of it. A record of an earlier place of this name, whose
  // workspace is gone, is no record of the one made now.
  const branch = `codecast/${name}`;
  if (fs.existsSync(path.join(repo, ".codecast", "worktrees", name))) return { why: "a folder of that name exists" };
  // Made here, only where no branch of that name exists (an all-zero old value): acquire takes over one that does.
  const sha = git(repo, "rev-parse", "--verify", `${at}^{commit}`).stdout.trim();
  if (!sha) return { why: `${at} is no commit here` };
  if (git(repo, "update-ref", `refs/heads/${branch}`, sha, "0".repeat(40)).status !== 0) return { why: `its branch ${branch} exists` };
  // Given back when no workspace came of it, or a landing that failed here would use a number up. Only the branch as it
  // was made: one that moved, or that a worktree has checked out, is somebody's by now.
  const giveBack = () => {
    const used = git(repo, "worktree", "list", "--porcelain");
    if (used.status === 0 && !used.stdout.split("\n").includes(`branch refs/heads/${branch}`)) git(repo, "update-ref", "-d", `refs/heads/${branch}`, sha);
  };
  const acquireWorkspace = acquire ?? (await import("../workspace/lifecycle.js")).acquireWorkspace;
  const purpose = { kind: "land-place" as const, pid: process.pid, started_at: Date.now() };
  const { makingFirst } = await import("../workspace/materializeSlot.js");
  const { workspace, created } = await makingFirst(() => acquireWorkspace(repo, name, { branch, purpose, skipPool: true, noPorts: true, skipHooks: true, skipSetup: true, despiteDiskHold: true }))
    .catch((err) => { giveBack(); throw err; });
  if (!created) return { why: "somebody else made it meanwhile" };
  // Off its branch, so a rebase in it never moves one.
  git(workspace.path, "checkout", "-q", "--detach");
  writeRecord(headFile, git(workspace.path, "rev-parse", "HEAD").stdout.trim());
  return { tree: workspace.path, from: null };
}

function heldPlace(repo: string, name: string, opened: Opened, records: string, unlock: () => void, opts: LandPlaceOptions & { log: (line: string) => void }): ScratchTree {
  const { tree, from } = opened;
  const headFile = path.join(records, `${name}.head`);
  const log = opts.log;
  let released = false;
  let setUp = false;
  let installed = false;
  const release = async () => {
    if (released) return;
    released = true;
    off();
    try { leave(tree, name, headFile, installed, opts.park, log); } finally { unlock(); }
  };
  const off = releaseOnSignal(release);
  return {
    path: tree,
    setup: async (again = false) => {
      if (setUp && !again) return;
      const { resolveManifest } = await import("../workspace/resolver.js");
      const manifest = resolveManifest(tree);
      // Each time, so a rotated or withdrawn key reaches the next landing.
      await syncCopies(manifest, repo, tree, path.join(records, `${name}.copied`));
      installed = true;
      if (from === null && !setUp) {
        const heal = opts.heal ?? (async (r: string, n: string) => (await import("../workspace/lifecycle.js")).healWorkspace(r, n));
        const { makingFirst } = await import("../workspace/materializeSlot.js");
        await makingFirst(() => heal(repo, name));
      } else {
        const { installKey, readInstallStamp } = await import("../workspace/installStamp.js");
        const { install } = manifest.setup;
        const last = readInstallStamp(tree);
        if (install.length && last !== installKey(tree, install, manifest.run?.depsKey)) {
          await installIn(tree, name, manifest);
          log(`installed dependencies in ${name} again: ${last ? "what an install reads changed since the last install" : "no install of it is on record as finished"}`);
        }
        if (!setUp && (manifest.setup.generate.length || manifest.setup.migrate.length)) {
          const { runSetup } = await import("../workspace/setup.js");
          await runSetup(manifest, tree, { skipPhases: ["install"], stream: null });
        }
      }
      await requireFreshCopies(tree, name, log);
      setUp = true;
    },
    release,
  };
}

/** The workspace's install step in the place. The record of the last one goes first, so an install that fails or is
 *  killed part way is run again by the next landing, whatever its commit. */
async function installIn(tree: string, name: string, manifest: WorkspaceManifest): Promise<void> {
  const { dropInstallStamp } = await import("../workspace/installStamp.js");
  const { runSetup } = await import("../workspace/setup.js");
  dropInstallStamp(tree);
  try { await runSetup(manifest, tree, { skipPhases: ["generate", "migrate"], stream: null }); } catch (err) {
    throw new Error(`installing dependencies in ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The place's env files (`[setup] copy`) made what the main checkout holds now. `record` lists what the tool copied in
 * earlier: a file of it whose source or manifest entry is gone is removed, and a folder is copied anew, so no landing
 * runs on a key that was withdrawn. Only untracked files inside the place that the tool itself copied are ever removed.
 * A copy or a removal that fails throws: a landing never goes on with an old key.
 */
async function syncCopies(manifest: WorkspaceManifest, repo: string, tree: string, record: string): Promise<void> {
  const { copyFiles } = await import("../workspace/copy.js");
  const wanted = manifest.setup.copy.map((p) => path.normalize(p));
  const before = (readText(record) ?? "").split("\n").filter(Boolean);
  for (const rel of before) {
    const src = path.join(repo, rel);
    const kept = wanted.includes(rel) && fs.existsSync(src);
    if (!kept || fs.statSync(src).isDirectory()) removeCopy(tree, rel);
  }
  // Written before the copy, so a landing killed in it still leaves every copied file on the record.
  writeRecord(record, wanted.filter((rel) => fs.existsSync(path.join(repo, rel))).join("\n"));
  const { failed } = copyFiles(manifest, repo, tree, { log: () => {}, overwrite: true });
  if (failed.length) throw new Error(`the env files of ${path.basename(tree)} could not be brought up to date: ${failed.map((f) => `${f.path} (${f.why})`).join(", ")}`);
}
function removeCopy(tree: string, rel: string): void {
  const at = path.join(tree, rel);
  if (!fs.existsSync(at)) return;
  const inside = path.relative(fs.realpathSync(tree), path.join(fs.realpathSync(path.dirname(at)), path.basename(at)));
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) throw new Error(`${rel} is not a file inside ${path.basename(tree)}`);
  const tracked = git(tree, "ls-files", "--", rel);
  if (tracked.status !== 0) throw new Error(`git could not say whether ${rel} is tracked: ${tail(tracked.stderr)}`);
  // The commit's own file, whatever a copy once wrote over it.
  if (tracked.stdout.trim()) return;
  fs.rmSync(at, { recursive: true });
}

/** A `file:` dependency's installed copy that differs from its folder is installed again, once; still stale fails. */
async function requireFreshCopies(tree: string, name: string, log: (line: string) => void): Promise<void> {
  const { staleFileDepCopy } = await import("../workspace/reinstall.js");
  const stale = staleFileDepCopy(tree);
  if (!stale) return;
  log(`${stale} in ${name}; installing again`);
  const { resolveManifest } = await import("../workspace/resolver.js");
  await installIn(tree, name, resolveManifest(tree));
  const still = staleFileDepCopy(tree);
  if (still) throw new Error(`${still} in ${name}, even after installing again`);
}

/** The tracked files a landing's own steps are known to write: those its commit lists as generated
 *  (.codecast/generated.toml), and the lockfiles, which an install may rewrite. */
function ownOutput(tree: string, installed: boolean): (file: string) => boolean {
  const { generators } = readGenerators(defaultExec, tree, "HEAD");
  return (file) => writtenBy(generators, file) || (installed && LOCKFILES.includes(file));
}

/** The end of a landing in the place: tracked files its own steps wrote are put back (ownOutput), and the place is left
 *  on a commit origin has, which is recorded. Any other edit may be somebody's, so a place with one, or with an
 *  untracked file, is said and kept whole as it is, unrecorded, and the next landing leaves it alone too. */
function leave(tree: string, name: string, headFile: string, installed: boolean, park: string | undefined, log: (line: string) => void): void {
  const kept = (why: string) => log(`left the land place ${name} as it is: ${why}`);
  const open = openGitWork(tree);
  if (open) return kept(`git has work open there (${open})`);
  const status = () => git(tree, "status", "--porcelain", "--untracked-files=all", "--no-renames", "-z");
  const changed = status().stdout.split("\0").filter(Boolean).map((l) => ({ how: l.slice(0, 2), file: l.slice(3) }));
  const own = ownOutput(tree, installed);
  if (changed.length && changed.every((c) => own(c.file) && !/[?AU]/.test(c.how))) {
    const files = changed.map((c) => c.file);
    git(tree, "checkout", "-q", "HEAD", "--", ...files);
    log(`put back what the landing's steps wrote in ${name} (${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""})`);
  }
  const now = status();
  if (now.status !== 0) return kept(`git could not read it: ${tail(now.stderr)}`);
  if (now.stdout.trim()) return kept("it holds files that are not committed");
  const head = git(tree, "rev-parse", "HEAD").stdout.trim();
  if (!onOrigin(tree, head)) {
    const to = [park, "refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"]
      .filter((r): r is string => !!r)
      .map((r) => git(tree, "rev-parse", "--verify", "-q", `${r}^{commit}`).stdout.trim())
      .find(Boolean);
    if (!to) return kept(`its commit ${short(head)} is not on origin, and no commit of origin's was found to leave it at`);
    const moved = git(tree, "checkout", "-q", "--detach", to);
    if (moved.status !== 0) return kept(`git could not move it to ${short(to)}: ${tail(moved.stderr)}`);
  }
  writeRecord(headFile, git(tree, "rev-parse", "HEAD").stdout.trim());
}
