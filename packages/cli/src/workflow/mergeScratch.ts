// What the Merge station (mergeStation.ts) holds on this machine while it
// works: the checkout's merge lock, and a worktree of its own to rebase and
// deploy from. The lease that orders deploys across machines is the server's
// (land/repoLease.ts).
//
// The lock makes rebase, before-merge deploys and the merge one critical
// section per checkout: two stations never share a scratch tree's sweep, and
// never interleave their convex deploys from here. It lives beside convex's
// own deploy lock, under the repository's common git dir, so every worktree
// of the checkout shares it.

import { spawnSync } from "../proc.js";
import { stepGroups, STOP_GRACE_MS, alive } from "../land/stepGroups.js";
export type { StepTiming } from "../land/stepProgress.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { defaultExec, fetchOrigin, sleepSync, type Wait } from "../lineMerge.js";
import { heldReason, realSpelling } from "../workspace/treePolicy.js";
import type { TrashHooks } from "../workspace/trash.js";
import type { PersistedWorkspaceState } from "../workspace/contract.js";
import { NoRoomToMake } from "../workspace/materializeSlot.js";
import { DiskFullError } from "../diskFull.js";

/** A checkout the station rebases and runs the before-merge steps in. `setup` installs what the steps need (the
 *  workspace's env files and dependencies); a merge with no step to run never pays for it, and `again` runs it anew
 *  when the dependencies changed under the tree. */
export type ScratchTree = { path: string; setup: (again?: boolean) => Promise<void>; release: () => Promise<void> };

const LOCK_POLL_MS = 2000;
const SCRATCH_PREFIX = "merge-scratch-";
/** Older than any Merge station may run (change.cast gives it 3600s, and a deploy it started may outlive it): a
 *  scratch tree this old has no step running in it, so the sweep may remove it. */
export const SCRATCH_STALE_MS = 3 * 3_600_000;
/** How many times a tree is asked for, and the pause between tries. */
const TREE_ATTEMPTS = 3;
const TREE_RETRY_MS = 10_000;

const commonDir = (cwd: string) => defaultExec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd).stdout.trim() || path.join(cwd, ".git");

/** The repository's main checkout, whichever worktree `cwd` is in: scratch trees go under it, never nested in a run's worktree. */
export function mainCheckout(cwd: string): string {
  const common = commonDir(cwd);
  if (path.basename(common) === ".git") return path.dirname(common);
  return defaultExec("git", ["rev-parse", "--show-toplevel"], cwd).stdout.trim() || cwd;
}

/** When a process started, as `ps` says it: with its pid, the identity a reused pid cannot fake. Empty when unknown. */
function startedAt(pid: number): string {
  return defaultExec("ps", ["-o", "lstart=", "-p", String(pid)], "/").stdout.trim().replace(/\s+/g, " ");
}

const readLock = (file: string): string | null => { try { return fs.readFileSync(file, "utf-8").trim(); } catch { return null; } };

/** The lock's holder is gone: its pid is dead, or now belongs to a process started at another time (a reboot reused
 *  it). A lock with no pid yet (its maker died between making and writing it) is gone once it is old. */
export function holderGone(content: string, file: string): boolean {
  const [pid, ...start] = content.split(" ");
  if (!Number(pid)) { try { return Date.now() - fs.statSync(file).mtimeMs > 30_000; } catch { return false; } }
  if (!alive(Number(pid))) return true;
  // A `ps` that answers nothing (a transient failure) proves nothing: only a different start time means a reused pid.
  const now = start.length ? startedAt(Number(pid)) : "";
  return now !== "" && now !== start.join(" ");
}

/**
 * Take the checkout's merge lock, waiting while a live station holds it. The lock is a file made with O_EXCL that
 * names its holder's pid and start time. A lock whose holder is gone is removed only under a takeover claim (a
 * directory made atomically, so one waiter at a time), and only when it still holds the content judged gone, so a
 * lock another waiter took meanwhile is never removed; then every waiter races on O_EXCL again. A station reads its
 * lock back to be sure it holds it, and tries again when it cannot.
 */
export async function takeMergeLock(cwd: string, log: (line: string) => void): Promise<() => void> {
  const lock = path.join(commonDir(cwd), "codecast", "merge.lock");
  const claim = `${lock}.takeover`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const me = `${process.pid} ${startedAt(process.pid)}`.trim();
  let told = "";
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx");
      fs.writeSync(fd, me);
      fs.closeSync(fd);
      if (readLock(lock) === me) break;
      continue;
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
    }
    const seen = readLock(lock);
    if (seen === null) continue;
    if (holderGone(seen, lock)) {
      try {
        fs.mkdirSync(claim);
      } catch {
        // Another waiter is taking it over; a claim its maker abandoned is cleared once old.
        try { if (Date.now() - fs.statSync(claim).mtimeMs > 30_000) fs.rmSync(claim, { recursive: true, force: true }); } catch {}
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      try { if (readLock(lock) === seen) fs.rmSync(lock, { force: true }); } finally { fs.rmSync(claim, { recursive: true, force: true }); }
      continue;
    }
    const pid = seen.split(" ")[0] || "unknown";
    if (told !== pid) { log(`waiting for the merge already running in this checkout (pid ${pid}) to finish`); told = pid; }
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
  }
  const release = () => { if (readLock(lock) === me) fs.rmSync(lock, { force: true }); };
  process.once("exit", release);
  return release;
}

type Log = (line: string) => void;
/** Its own output's last line is a station's answer, so what no caller logs goes to stderr. */
const toStderr: Log = (line) => console.error(line);

const shortSha = (sha: string) => sha.slice(0, 12);
const errorLine = (said: string) => said.trim().split("\n")[0] || "no reason given";

/** Thrown where git gives no clear answer: then nothing is known to be safe, and nothing goes. */
class Unclear extends Error {}

/** The commit `branch` is at, or null when there is no such branch. */
function branchTip(repo: string, branch: string): string | null {
  const ref = `refs/heads/${branch}`;
  const r = defaultExec("git", ["for-each-ref", "--format=%(objectname) %(refname)", ref], repo);
  // A ref git cannot read is a warning on stderr and no line, which must not read as no branch.
  if (r.status !== 0 || r.stderr.trim()) throw new Unclear(`git could not read its branch (${errorLine(r.stderr)})`);
  return r.stdout.split("\n").map((l) => l.split(" ")).find(([, name]) => name === ref)?.[0] ?? null;
}

/** What git's list of worktrees says of the one at `tree`: the commit checked out there, and why it is locked (`git
 *  worktree lock`), if it is. Read from the list, since a folder that lost its .git link would answer for the checkout
 *  around it. Null when neither the folder nor git's record of it is there. */
function listedTree(repo: string, tree: string): { head: string; locked: string | null } | null {
  const r = defaultExec("git", ["worktree", "list", "--porcelain"], repo);
  if (r.status !== 0) throw new Unclear(`git could not list the worktrees (${errorLine(r.stderr)})`);
  const at = realSpelling(tree);
  const entry = r.stdout.split("\n\n").map((e) => e.split("\n")).find((lines) => lines[0]?.startsWith("worktree ") && realSpelling(lines[0].slice("worktree ".length)) === at);
  if (!entry && !fs.existsSync(tree)) return null;
  const head = entry?.find((l) => l.startsWith("HEAD "))?.slice("HEAD ".length);
  if (!head || /^0+$/.test(head)) throw new Unclear("git does not say which commit it is at");
  const lock = entry!.find((l) => /^locked( |$)/.test(l));
  return { head, locked: lock === undefined ? null : `it is locked (git worktree lock)${lock.slice("locked".length).trim() ? `: ${lock.slice("locked ".length)}` : ""}` };
}

const isAncestor = (repo: string, commit: string, of: string) => defaultExec("git", ["merge-base", "--is-ancestor", commit, of], repo).status === 0;

/** Null when origin's default branch holds `commit`, or its content (a squash or a rebased landing makes new
 *  commits); else why it is not known to. No other ref of origin counts: a stale one would vouch for work that is
 *  gone there. It answers from the refs on disk and fetches nothing (fetchDefault). */
async function whyNotLanded(repo: string, commit: string): Promise<string | null> {
  const { originDefaultTip } = await import("../workspace/destroyGuard.js");
  const base = await originDefaultTip(repo);
  if (!base) return "origin's default branch is not known here";
  if (isAncestor(repo, commit, base.oid)) return null;
  const { contentAlreadyInBase } = await import("../worktreeGc.js");
  const { createGitCapabilityStore } = await import("../gitCapability.js");
  return (await contentAlreadyInBase(repo, base.oid, createGitCapabilityStore(), commit)) ? null : `${shortSha(commit)} is not known to be on ${base.name}`;
}

/** Fetch origin's default branch once; whether it came. A landing pushed to the repository's URL with a token
 *  (landPush.ts) does not move this checkout's origin/<branch>, so right after one a landed commit looks unlanded. */
async function fetchDefault(repo: string): Promise<boolean> {
  const { originDefaultTip } = await import("../workspace/destroyGuard.js");
  const base = await originDefaultTip(repo);
  return !!base && fetchOrigin(defaultExec, repo, [base.name.replace(/^origin\//, "")]).status === 0;
}

/** Change refs in one transaction: every command of it happens, or none. Null, or why git refused. */
function changeRefs(repo: string, commands: string[]): string | null {
  const r = spawnSync("git", ["update-ref", "--stdin"], { cwd: repo, encoding: "utf-8", input: `${commands.join("\n")}\n`, timeout: 60_000 });
  return r.status === 0 ? null : errorLine(r.stderr || r.error?.message || "git update-ref did not finish");
}

/** The ref that keeps `sha` of `branch` out of refs/heads, and the command that makes it. One already there at the same
 *  commit is fine; at another, the command fails. */
async function keptRef(repo: string, branch: string, sha: string): Promise<{ ref: string; command: string }> {
  const { KEPT_REF_PREFIX } = await import("../worktreeArchive.js");
  const ref = `${KEPT_REF_PREFIX}${branch}/${shortSha(sha)}`;
  const there = defaultExec("git", ["rev-parse", "--verify", "--quiet", ref], repo).stdout.trim() === sha;
  return { ref, command: `${there ? "verify" : "create"} ${ref} ${sha}` };
}

/**
 * Move `branch`, last seen at `sha`, out of refs/heads to `refs/codecast/kept/<branch>/<short sha>`, where its commits
 * stay and no search through the branches finds them (flowRunSubject.ts committedTaskBranch would take one for the
 * task's own). One transaction, so the commit always has exactly one name: a branch that moved since, or a kept ref
 * at another commit, changes nothing. Nothing removes kept refs by itself. Returns whether it moved.
 */
export async function moveBranchToKept(repo: string, branch: string, sha: string, why: string, log: Log = toStderr): Promise<boolean> {
  const { ref, command } = await keptRef(repo, branch, sha);
  const failed = changeRefs(repo, [command, `delete refs/heads/${branch} ${sha}`]);
  log(failed ? `branch ${branch} stays at ${shortSha(sha)}: ${why}, and it could not be moved to ${ref} (${failed})` : `branch ${branch} is now ${ref} at ${shortSha(sha)}: ${why}`);
  return !failed;
}

type Scratch = Pick<PersistedWorkspaceState, "name" | "path" | "branch"> & Partial<Pick<PersistedWorkspaceState, "manifest" | "sessions">>;

/** The changed and untracked files of a scratch tree as its line names them (ignored ones do not count); empty when
 *  there are none or its folder is gone. `at`: where the tree stands now. Throws when git cannot say, which for a sweep
 *  (`strict`) includes a status that ends well with a warning. */
async function uncommittedIn(s: Scratch, strict: boolean, at = s.path): Promise<string> {
  if (!fs.existsSync(at)) return "";
  const { ownCheckout } = await import("../worktreeLegacy.js");
  if (!ownCheckout(at)) throw new Unclear("git does not see its folder as a checkout, so its uncommitted files are not known");
  const { uncommittedPaths } = await import("../workspace/destroyGuard.js");
  let warned = "";
  const files = await uncommittedPaths(at, s.manifest?.setup.share, (said) => { warned = said; }).catch((err) => { throw new Unclear(`git status failed (${errorLine(String(err?.stderr || err?.message || err))})`); });
  if (strict && warned) throw new Unclear(`git status warned (${errorLine(warned)}), so its uncommitted files are not all known`);
  return files.length ? `${files.slice(0, 3).map((f) => JSON.stringify(f).slice(1, -1)).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}` : "";
}
const uncommitted = (files: string) => (files ? `uncommitted: ${files}` : "");

/** Why a scratch tree is in use: a session its record names, or a process in it by the host disk sweep's own check
 *  (hostDiskSweep.ts worktreeUse), under each path it stands or stood at. What cannot be read counts as in use. */
async function usedBy(repo: string, s: Scratch, ...at: string[]): Promise<string | null> {
  if (s.sessions?.length) return "a session acquired it or worked in it";
  const { worktreeUse } = await import("../hostDiskSweep.js");
  const { readProcessArgs, readProcessCwds } = await import("../land/scan.js");
  const [cwds, args] = await Promise.all([readProcessCwds().catch(() => null), readProcessArgs().catch(() => null)]);
  const reads = { inUsePaths: [], processCwds: async () => cwds, processArgs: async () => args, log: () => {} };
  for (const p of new Set([s.path, ...at].flatMap((a) => [path.resolve(a), realSpelling(a)]))) {
    // No start time: the release writes the record itself, so a changed one says nothing here.
    const why = await worktreeUse(repo, p, reads, Infinity).catch((err) => `could not tell who uses it (${errorLine(String(err?.message ?? err))})`);
    if (why) return why;
  }
  return null;
}

/** The record of a scratch tree as it is now, or null when it is gone or no longer the station's own: somebody
 *  acquired the tree meanwhile (lifecycle.ts takeOverScratch), or another sweep released it. */
async function stillScratch(repo: string, name: string): Promise<Scratch | null> {
  const { readState } = await import("../workspace/contract.js");
  const now = readState(repo, name);
  return now?.purpose?.kind === "merge-scratch" ? now : null;
}

/** A sweep's last look at a tree, once its folder is renamed and nobody finds it at its path any more, as a destroy
 *  looks (destroyGuard.ts destroyTrashHooks): what it was judged on must still be so, or it goes back where it stood. */
function lastLook(repo: string, s: Scratch, head: string | null): TrashHooks {
  let giveBack = (_trash: string) => {};
  return {
    prepare: async (trash) => {
      const { branchOf, giveGitDirBack, takeGitDirInto } = await import("../workspace/destroyGuard.js");
      const branch = branchOf(trash);
      giveBack = (at) => giveGitDirBack(at, branch, s.path);
      takeGitDirInto(trash);
      const now = await stillScratch(repo, s.name);
      if (!now) throw new Unclear("somebody took it over as it was being removed");
      if (fs.existsSync(path.join(trash, ".git", "locked"))) throw new Unclear("it was locked as it was being removed");
      const at = defaultExec("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], trash).stdout.trim();
      if (at !== head) throw new Unclear(`its HEAD moved to ${shortSha(at) || "no commit"} as it was being removed`);
      const files = await uncommittedIn(now, true, trash);
      if (files) throw new Unclear("files were written as it was being removed");
      const used = await usedBy(repo, now, trash);
      if (used) throw new Unclear(used);
    },
    undo: (trash) => giveBack(trash),
  };
}

/** Whether a sweep has already said `line` of this tree at these commits; if not, notes that it has now. The note lies
 *  beside the workspace's record, which goes with the tree, since every sweep is a process of its own. One that cannot
 *  be read or written only repeats the line. */
async function saidBefore(repo: string, name: string, line: string, commits: string): Promise<boolean> {
  try {
    const { WORKSPACES_STATE_DIR } = await import("../workspace/contract.js");
    const file = path.join(repo, WORKSPACES_STATE_DIR, name, "scratch-stays.txt");
    const now = `${commits}\n${line}\n`;
    if (fs.existsSync(file) && fs.readFileSync(file, "utf-8") === now) return true;
    fs.writeFileSync(file, now);
  } catch {}
  return false;
}

/**
 * Let a scratch tree and its branch go without losing a commit only they hold. A sweep (`whole`) leaves both in place
 * unless the branch's commit and the tree's own (they differ when it is detached, or was stopped in the middle of a
 * rebase) are both on origin's default branch, no file in it is uncommitted and no process or session is in it, asked
 * again as it goes (lastLook); why it stays is said once, not at every sweep, and one that goes leaves a line. A
 * station's own tree goes at its end either way, naming the uncommitted files that go with it; what is not landed moves
 * to a kept ref, judged again after one fetch when this run has landed. One that is locked, or on the host's never-touch
 * list, stays in both. The branch goes only after the tree has, only from the commit that was judged, and not when it is
 * held by then. `unsure`: why a sweep keeps it whatever it holds. Never throws: whatever fails is logged, and stays.
 */
async function letTreeGo(repo: string, s: Scratch, mode: "whole" | "end", log: Log, unsure = ""): Promise<void> {
  const held = heldReason(s.path);
  if (held) { if (mode === "end") log(`scratch tree ${s.name} stays at ${s.path}: ${held}`); return; }
  const whole = mode === "whole";
  let tip: string | null = null, head: string | null = null, gone = false;
  const stays = async (...why: Array<string | null>) => {
    const files = uncommitted(await uncommittedIn(s, whole).catch(() => ""));
    const line = `scratch tree ${s.name} stays at ${s.path}, branch ${s.branch}${tip ? ` at ${shortSha(tip)}` : ""}: ${[...why, files].filter(Boolean).join("; ")}`;
    if (!whole || !(await saidBefore(repo, s.name, line, `${tip} ${head}`))) log(line);
  };
  try {
    tip = branchTip(repo, s.branch);
    const listed = listedTree(repo, s.path);
    head = listed?.head ?? null;
    const judge = async () => [tip && (await whyNotLanded(repo, tip)), head && head !== tip ? await whyNotLanded(repo, head) : null];
    let [tipWhy, headWhy] = await judge();
    if (!whole && landedAs() && (tipWhy || headWhy) && (await fetchDefault(repo))) [tipWhy, headWhy] = await judge();
    if (whole) {
      const why = [unsure, listed?.locked, await usedBy(repo, s), tipWhy, headWhy && `its HEAD ${headWhy}`].map((w) => w ?? "");
      if (why.some(Boolean) || (await uncommittedIn(s, true))) return await stays(...why);
    } else if (listed?.locked) return await stays(listed.locked);
    if (head && headWhy && !(tip && isAncestor(repo, head, tip))) {
      const { ref, command } = await keptRef(repo, s.branch, head);
      const failed = changeRefs(repo, [command]);
      if (failed) return await stays(`its HEAD ${headWhy}, and could not be kept as ${ref} (${failed})`);
      log(`scratch tree ${s.name}'s HEAD is kept as ${ref}: ${headWhy}`);
    }
    const lost = whole ? "" : await uncommittedIn(s, false).catch((err) => `not known, ${errorLine(err.message)}`);
    const { OperationInProgress } = await import("../workspace/portReservations.js");
    try {
      const { releaseWorkspace } = await import("../workspace/lifecycle.js");
      // Whoever took the tree over, or released it, between the look at it and now has it.
      if (whole && !(await stillScratch(repo, s.name))) return;
      const released = await releaseWorkspace(repo, s.name, whole ? lastLook(repo, s, head) : undefined);
      if (whole && !released) return;
      if (fs.existsSync(s.path)) throw new Error("its folder is still there");
      gone = true;
    } catch (err) {
      // Another sweep is releasing it, or somebody acquires it: theirs to say, and the next sweep looks again.
      if (whole && err instanceof OperationInProgress) return;
      const said = errorLine(err instanceof Error ? err.message : String(err));
      return await stays(err instanceof Unclear ? said : `it could not be released (${said})`);
    }
    if (whole) log(`scratch tree ${s.name} is removed from ${s.path}, branch ${s.branch}${tip ? ` at ${shortSha(tip)}` : ""}${head && head !== tip ? `, HEAD at ${shortSha(head)}` : ""}`);
    else if (lost) log(`scratch tree ${s.name} is gone, and with it its uncommitted files: ${lost}`);
    // A branch of another name is not the station's to remove.
    if (!tip || s.branch !== `codecast/${s.name}`) return;
    const heldNow = heldReason(s.path);
    if (heldNow) return log(`branch ${s.branch} stays, its scratch tree is gone: ${heldNow}`);
    if (tipWhy) return void (await moveBranchToKept(repo, s.branch, tip, tipWhy, log));
    const failed = changeRefs(repo, [`delete refs/heads/${s.branch} ${tip}`]);
    if (failed && branchTip(repo, s.branch)) log(`branch ${s.branch} stays, its scratch tree is gone: ${failed}`);
  } catch (err) {
    const said = errorLine(err instanceof Error ? err.message : String(err));
    if (gone) log(`branch ${s.branch} stays, its scratch tree is gone: ${said}`);
    else await stays(unsure, said);
  }
}

/** Release the scratch trees stations left behind (killed before their cleanup ran): only workspaces marked as the
 *  Merge station's own, older than any station runs, whose maker is gone, that nobody uses or locked, and that hold no
 *  commit origin's default branch lacks and no uncommitted file (letTreeGo). A record that does not say who made the
 *  tree, or when, proves neither: that tree stays. A workspace merely named like one is a person's and stays. Called
 *  under the merge lock, and by a deploy step before it takes a tree: a tree it removes has no live maker. Never throws. */
export async function sweepScratchTrees(repo: string, now = Date.now(), log: Log = toStderr): Promise<void> {
  try {
    const { listStates } = await import("../workspace/contract.js");
    for (const s of listStates(repo)) {
      const p = s.purpose;
      if (p?.kind !== "merge-scratch" || !s.name.startsWith(SCRATCH_PREFIX)) continue;
      const known = Number.isInteger(p.pid) && p.pid > 0 && Number.isFinite(p.started_at) && p.started_at > 0;
      if (known && (now - p.started_at < SCRATCH_STALE_MS || alive(p.pid))) continue;
      await letTreeGo(repo, s, "whole", log, known ? "" : "its record does not say which process made it, or when");
    }
  } catch (err) {
    log(`old scratch trees were not looked at: ${errorLine(err instanceof Error ? err.message : String(err))}`);
  }
}

// A station's signal handlers and its lease watcher stop the same steps.
export const { trackStep, stopSteps, watch: watchStationSteps } = stepGroups();

/** The sha the merge landed as, once it has (merge.json is written first): a station stopped after that point still
 *  merged, and says so with exit 0, so the graph does not call a merged change "not merged". */
let landed: string | null = null;
export function noteLanded(sha: string | null): void { landed = sha; }
export const landedAs = (): string | null => landed;

/** How many trees hold a signal handler here, which ends the process itself once its tree is released. */
let treeExits = 0;
export const treeOwnsExit = (): boolean => treeExits > 0;

/** What production may be left on if the station is stopped now: set while a step goes out again from main to
 *  replace a deploy, so a stop in the middle says so on the way out. */
let restoring: string | null = null;
export function noteRestoring(what: string | null): void { restoring = what; }

/** What a signalled station finishes before a tree's handler here may exit the process: its lease's release, which
 *  must not be cut off by a tree released first. */
let exitHold: Promise<unknown> = Promise.resolve();
export function holdExit(work: Promise<unknown>): void { exitHold = Promise.all([exitHold, work.catch(() => {})]); }

/** On SIGTERM or SIGINT: stop the running step, then release the tree; a step that will not stop leaves its tree to
 *  the age-based sweep. Returns whether the tree was released. */
export async function shutDown(release: () => Promise<void>, graceMs = STOP_GRACE_MS): Promise<boolean> {
  if (!(await stopSteps(graceMs))) return false;
  await release();
  return true;
}

/** A tree from `make`, asked for again when refused: making a worktree can be refused for a moment (another acquire
 *  holds the machine's port reservations, or a crashed one's lock is being cleared). Each refusal is said with `why`,
 *  what the tree is for ("to rebase in"); the last one comes back as the error. */
export async function treeWithRetries(make: () => Promise<ScratchTree>, why: string, log: (line: string) => void, wait: Wait = sleepSync): Promise<ScratchTree | { error: string }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await make();
    } catch (err) {
      const said = err instanceof Error ? err.message : String(err);
      // Out of the wait its caller gave it (makingWithin): another try would only fail the same way.
      // A disk short of room (diskFull.ts) does not free itself in the seconds between tries either.
      if (err instanceof NoRoomToMake || err instanceof DiskFullError) return { error: said };
      if (attempt >= TREE_ATTEMPTS) return { error: `could not make a worktree ${why} after ${TREE_ATTEMPTS} tries: ${said}` };
      log(`could not make a worktree ${why} (try ${attempt} of ${TREE_ATTEMPTS}): ${said}; trying again in ${TREE_RETRY_MS / 1000}s`);
      wait(TREE_RETRY_MS);
    }
  }
}

/** A worktree acquired the way a run's is (`cast ws`), marked as the station's own, without its setup until `setup`
 *  asks for it. Released (letTreeGo) on SIGTERM or SIGINT once its step has stopped; a SIGKILL leaves it to the sweep. The Merge
 *  station's trees. */
export async function acquiredTree(repo: string, at: string, log: Log = toStderr): Promise<ScratchTree> {
  const { acquireWorkspace, healWorkspace } = await import("../workspace/lifecycle.js");
  const { makingFirst } = await import("../workspace/materializeSlot.js");
  const name = `${SCRATCH_PREFIX}${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const branch = `codecast/${name}`;
  const purpose = { kind: "merge-scratch" as const, pid: process.pid, started_at: Date.now() };
  const { workspace } = await makingFirst(() => acquireWorkspace(repo, name, { branch, startPoint: at, purpose, noPorts: true, skipHooks: true, skipSetup: true, despiteDiskHold: true }));
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    treeExits--;
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.off(sig, onSignal);
    await letTreeGo(repo, { name, path: workspace.path, branch, manifest: workspace.manifest }, "end", log);
  };
  function onSignal(sig: NodeJS.Signals) {
    if (restoring) console.log(`stopped while ${restoring}: production may run a backend the default branch lacks until the next merge or deploy`);
    void shutDown(release).finally(() => exitHold).finally(() => {
      if (landed) { console.log(landed); process.exit(0); }
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, onSignal);
  treeExits++;
  let setUp = false;
  return {
    path: workspace.path,
    setup: async (again = false) => { if (!setUp || again) { await makingFirst(() => healWorkspace(repo, name)); setUp = true; } },
    release,
  };
}
