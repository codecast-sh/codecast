/**
 * What every worktree holds that main does not, judged by content.
 *
 * Commit ancestry cannot answer it here: main's history was rewritten after
 * April 2026, so a worktree cut before or after that reads thousands of
 * commits "ahead" whether or not its work landed, and a rebase or `git apply`
 * landing gives the same change a new SHA anyway. So each worktree's own work
 * is taken as the diff from the commit it was created at (its reflog's first
 * entry), or from the main it has since moved onto (worktreeBase), to its
 * working tree, untracked files included, and each file in it is compared
 * with main:
 *
 *   same      the file's content already equals main's
 *   absorbed  main and the worktree both changed it, and main already holds
 *             the worktree's change: its added lines, without its removed ones
 *   only      main has not touched the file since the worktree was cut: only
 *             the worktree changed it, so it lands cleanly
 *   both      main and the worktree both changed it, and main lacks the
 *             worktree's change: landing it takes judgment
 *
 * The tree's verdict follows from those and from who is still in it. Only a
 * finished tree is ever proposed for landing or pruning: one a live session
 * owns, a process sits in, or that changed within ACTIVE_MS is "live" and
 * left alone. A tree a line run made is never proposed for landing, however
 * quiet: the run ships its change itself once a person decides, and a hand
 * landing it first would ship a fix nobody approved (Union's ship of Oct 22
 * took 14 runs' repro tests into main this way). A tree a session marked held
 * (hold.ts, `cast land hold`) is never landed or pruned either, whatever it
 * holds: its work stays on its branch until the hold is released.
 *
 * All index work happens in a private copy of the worktree's index, so a scan
 * never changes what a session has staged.
 */

import { isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isUnsupportedMergeTreeWriteTreeError } from "../gitCapability.js";
import { PATCH_FLAGS } from "../gitPatch.js";
import { execFileAsync, spawn } from "../proc.js";
import { fetchRemote, waitAtMost } from "../gitFetch.js";
import { procCwds } from "../processCwds.js";
import { readHold } from "./hold.js";
import type { RunTreesInUse } from "../worktreeGc.js";

/** A tree touched this recently is treated as in use whatever the roster says. */
export const ACTIVE_MS = 2 * 60 * 60_000;
/** A finished tree untouched this long is stale: archived and released, never landed. */
export const STALE_MS = 7 * 24 * 60 * 60_000;
/** A roster row counts as a live owner when it is still active and was updated this recently. */
export const LIVE_OWNER_MS = 3 * 24 * 60 * 60_000;

export type FileVerdict = "same" | "absorbed" | "only" | "both";

export type TreeVerdict =
  /** A live session or process is in it, it is locked, or it changed within ACTIVE_MS. */
  | "live"
  /** The repo's main checkout: where landing goes, never pruned. */
  | "primary"
  /** It holds no change of its own. */
  | "empty"
  /** Main already holds every change it made. */
  | "landed"
  /** Finished, untouched for STALE_MS, and still holding changes: archived, not landed. */
  | "stale"
  /** Finished recently with changes only it has: land them. */
  | "ready"
  /** Finished recently, and its changes collide with newer work on main. */
  | "review"
  /** A line run made it and it holds work main lacks, in use or not: the run ships that work after its decision, never a hand. */
  | "run"
  /** A session marked it held (hold.ts): its work stays on its branch, never landed or pruned, until released. */
  | "held"
  /** Another tree already holds every change it would land, in a newer form: landing it too can only regress that tree's work. */
  | "superseded";

/** Verdicts whose tree `cast land prune` archives and removes. */
export const PRUNABLE: ReadonlySet<TreeVerdict> = new Set(["empty", "landed", "stale", "superseded"]);

export interface RosterRow {
  short_id?: string;
  title?: string | null;
  work_state?: string | null;
  status?: string | null;
  project_path?: string | null;
  worktree_name?: string | null;
  updated_at?: number | null;
}

export interface TreeFile {
  path: string;
  verdict: FileVerdict;
  /** A = added, D = deleted, M = modified, relative to the tree's base. */
  status: string;
  /** Blob shas of the file at the tree's base and in the tree (all zeros when absent), for comparing trees with each other. */
  src?: string;
  dst?: string;
}

export interface TreeReport {
  repo: string;
  path: string;
  branch: string;
  head: string;
  /** The commit the tree's own work is measured from. */
  base: string;
  primary: boolean;
  /** Why the tree is in use (a live session, a process, recent edits), or null when finished. */
  inUse: string | null;
  verdict: TreeVerdict;
  /** One line on why the verdict, for a person. */
  reason: string;
  /** Most recent of the tree's HEAD reflog and its changed files' mtimes, in ms. */
  lastActivity: number;
  owner: { short_id: string; title: string | null; work_state: string | null } | null;
  counts: Record<FileVerdict, number>;
  files: TreeFile[];
  /** Other landable trees that change some of the same files differently: land one, then scan again before the next. */
  overlaps?: Array<{ path: string; files: string[] }>;
}

async function git(cwd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; encoding?: "utf-8" | "latin1" } = {}): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    encoding: opts.encoding ?? "utf-8",
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env },
  });
  return String(stdout);
}

const tryGit = (cwd: string, args: string[], opts?: Parameters<typeof git>[2]) => git(cwd, args, opts).then((s) => s.trim()).catch(() => "");

export interface WorktreeEntry { path: string; branch: string; head: string; locked: boolean; primary: boolean }

/** `git worktree list --porcelain`, the main checkout first. Entries whose directory is gone are dropped. */
export function parseWorktreeList(out: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  for (const block of out.split(/\n\n+/)) {
    const lines = block.split("\n");
    const wt = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!wt) continue;
    if (lines.some((l) => l.startsWith("prunable"))) continue;
    entries.push({
      path: wt,
      head: lines.find((l) => l.startsWith("HEAD "))?.slice(5) ?? "",
      branch: lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "") ?? "",
      locked: lines.some((l) => l === "locked" || l.startsWith("locked ")),
      primary: entries.length === 0,
    });
  }
  return entries;
}

/** The commit or ref that stands for main in `root`'s repository: origin's default branch, or the main checkout's own commit when there is no origin. Never "HEAD", which in a worktree means the worktree's own. */
export async function mainRefOf(root: string): Promise<string> {
  if (!(await tryGit(root, ["remote", "get-url", "origin"]))) return tryGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return (await tryGit(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])) || "origin/main";
}

/** Reflog actions that wrote a commit in the tree, against those that moved it to one made elsewhere (a reset, a checkout, a fast-forward, a rebase's start and finish). */
const COMMITTED = /^(commit|cherry-pick|revert|am)\b|^(rebase|pull)\b.*\((pick|reword|edit|squash|fixup|continue|merge)\)/;

/** Fixed, so that one tree scanned twice is measured from one and the same commit. */
const BASE_IDENTITY = Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "codecast"], [`GIT_${who}_EMAIL`, "land@codecast.sh"], [`GIT_${who}_DATE`, "@0 +0000"]]));

/** Commit `tree` on `parents`, with `files` as commit `from` holds them (absent where it has none). */
async function commitBase(cwd: string, tree: string, parents: string[], files: string[] = [], from = ""): Promise<string> {
  if (files.length) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cast-land-base-"));
    try {
      const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
      await git(cwd, ["read-tree", tree], { env });
      await git(cwd, ["update-index", "--force-remove", "--", ...files], { env });
      const kept = (await git(cwd, ["ls-tree", "-r", "-z", "--full-tree", from, "--", ...files.map((p) => `:(literal)${p}`)])).split("\0").filter(Boolean);
      for (const row of kept) {
        const [, mode, sha, file] = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(row)!;
        await git(cwd, ["update-index", "--add", "--cacheinfo", `${mode},${sha},${file}`], { env });
      }
      tree = (await git(cwd, ["write-tree"], { env })).trim();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  return (await git(cwd, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", "the base a tree's own work is measured from"], { env: BASE_IDENTITY })).trim();
}

/** Merge commit `theirs` into `ours` without touching any checkout, and commit the result. A file they conflict on takes `theirs`'s version, whole. */
async function mergeCommits(cwd: string, ours: string, theirs: string, mergeBase: string): Promise<string> {
  // Exit 1 is a merge with conflicts: the tree and the conflicted paths are on stdout all the same.
  const out = await git(cwd, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", `--merge-base=${mergeBase}`, ours, theirs])
    .catch((err) => { if (err?.code === 1 && err.stdout) return String(err.stdout); throw err; });
  const [tree, ...conflicted] = out.split("\0").filter(Boolean);
  return commitBase(cwd, tree, [ours, theirs], conflicted, theirs);
}

/** What the non-merge commits in `range` add and remove in each file, whatever their ids, messages and line numbers: a replayed commit's changes read as the original's, a revised file's do not. Read byte for byte, so two edits in another encoding never look alike. A path git must quote is left out. */
async function changesOf(cwd: string, range: string[]): Promise<Array<{ file: string; change: string }>> {
  const log = await git(cwd, ["-c", "core.quotePath=false", "log", "--no-merges", "--format=%x00", "--patch", ...PATCH_FLAGS, "--unified=0", "--no-renames", ...range], { encoding: "latin1" });
  return log.split(/\0|^(?=diff --git )/m).filter((p) => p.startsWith("diff --git a/")).map((patch) => {
    // `a/<path> b/<path>`, the same path twice.
    const names = patch.slice("diff --git ".length, patch.indexOf("\n"));
    return { file: Buffer.from(names.slice(2, (names.length - 1) / 2), "latin1").toString("utf-8"), change: patch.replace(/^(@@ |index ).*$/gm, "").trim() };
  });
}

/**
 * Whether the tree's files stand on the main at `fork`, not only its branch. A
 * mixed reset, or a rebase made in another worktree, moves the branch and
 * leaves the files behind; main's newer changes would then read as the tree
 * undoing them. Judged on the files main changed between the two that `at`
 * (the tree's commit) holds as main has them: more must be main's than old.
 */
async function filesStandOn(fork: string, cutFork: string, at: string, tree: string, working: ReadonlyMap<string, string>): Promise<boolean> {
  const committed = await treeBlobs(tree, at);
  let taken = 0, old = 0;
  for (const r of parseRawDiff(await git(tree, ["diff-tree", "-r", "--raw", "--no-renames", "--no-abbrev", cutFork, fork]))) {
    const blob = (sha: string | undefined) => sha ?? ZERO_BLOB;
    const [was, now] = [r.src, r.dst].map((sha) => (ZERO.test(sha) ? ZERO_BLOB : sha));
    if (blob(committed.get(r.path)) !== now) continue;
    const held = blob(working.get(r.path));
    if (held === now) taken++;
    else if (held === was) old++;
  }
  return taken >= old;
}

/**
 * The commit a tree's own work is measured from. That is the one it was cut
 * at (the first entry of its branch's reflog, else of its own HEAD reflog)
 * for as long as it stands on the main it was cut from. A tree that has since
 * taken a newer main (a rebase, a merge, a reset) is measured from what it
 * would be had it done no work: what it was cut with, on that main. From its
 * cut alone, main's own commits would read as the tree's work, and pruning 52
 * such trees wrote 38 GB of patches holding 8 MB of it (union-line-1,
 * 2026-12-18). Where no commit holds that content, one is written (it has no
 * ref; pruneTree gives it one).
 *
 * Commits the tree itself made that main now has by the same id stay its
 * work, so they are taken back out of the base: main may have reverted them
 * since, and only their content says whether they landed.
 *
 * For the main checkout, and when the reflog is gone, it is the merge base.
 * `mainRef` must not name the tree's own HEAD (mainRefOf).
 */
export async function worktreeBase(entry: WorktreeEntry, mainRef: string): Promise<string> {
  const tree = entry.path;
  const forkOf = (at: string) => tryGit(tree, ["merge-base", at, mainRef]);
  const fork = await forkOf("HEAD");
  if (entry.primary) return fork;
  let cut = "";
  const own = new Set<string>();
  const stood = [await tryGit(tree, ["rev-parse", "HEAD"])];
  for (const ref of [entry.branch, "HEAD"].filter(Boolean)) {
    const log = (await tryGit(tree, ["reflog", "show", "--format=%H %gs", ref])).split("\n").filter(Boolean).map((l) => /^(\S+) ?([^:]*)/.exec(l)!).map(([, sha, action]) => ({ sha, action }));
    for (const e of log) if (COMMITTED.test(e.action)) own.add(e.sha);
    if (ref === "HEAD") stood.push(...log.map((e) => e.sha));
    const first = log.pop()?.sha;
    if (!cut && first && (await git(tree, ["cat-file", "-e", `${first}^{commit}`]).then(() => true, () => false))) cut = first;
  }
  if (!cut || !fork) return cut || fork;
  const cutFork = await forkOf(cut);
  if (cutFork === fork) return cut;
  if (!cutFork) return fork; // cut from a history main no longer has
  // The newest main the files themselves stand on: HEAD's, else that of an earlier commit this tree had checked out.
  const working = await withWorkingIndex(tree, async (env) => {
    const rows = (await git(tree, ["ls-files", "-s"], { env })).split("\n").map((l) => /^\d+ ([0-9a-f]+) \d\t(.+)$/.exec(l));
    return new Map(rows.flatMap((m) => (m ? [[m[2], m[1]] as const] : [])));
  });
  const seen = new Set<string>();
  for (const at of new Set(stood)) {
    const main = await forkOf(at);
    if (main === cutFork) return cut;
    if (!main || seen.has(main)) continue;
    seen.add(main);
    if (!(await filesStandOn(main, cutFork, at, tree, working))) continue;
    try {
      // The cut's main is named as the merge base, so that an older main than it takes back what came between.
      let base = cut === cutFork ? main : await mergeCommits(tree, cut, main, cutFork);
      const landed = (await git(tree, ["rev-list", "--topo-order", "--parents", main, `^${cutFork}`])).split("\n").map((l) => l.split(" ")).filter(([sha, parent, merged]) => parent && !merged && own.has(sha));
      const cutWith = landed.length && cut !== cutFork ? new Set((await changesOf(tree, [cut, `^${cutFork}`])).map((c) => c.change)) : new Set<string>();
      // Newest first, so each comes out of a base that no longer holds what was built on it.
      for (const [sha, parent] of landed) {
        // A rebase replays what the tree was cut with too: a file such a commit changes just as it did there stays in the base.
        const changes = cutWith.size ? await changesOf(tree, ["-1", sha]) : [];
        const revised = new Set(changes.filter((c) => !cutWith.has(c.change)).map((c) => c.file));
        const replayed = [...new Set(changes.map((c) => c.file))].filter((f) => !revised.has(f));
        const without = await mergeCommits(tree, base, parent, sha);
        base = replayed.length ? await commitBase(tree, `${without}^{tree}`, [without], replayed, base) : without;
      }
      return base;
    } catch (err) {
      // An older git: more than the tree's own work, never less. Any other failure leaves the tree unjudged, and so kept.
      if (isUnsupportedMergeTreeWriteTreeError(err)) return cut;
      throw err;
    }
  }
  return cut;
}

/**
 * `git diff --raw` lines: `:<mode> <mode> <src blob> <dst blob> <status>\t<path>`.
 * Two kinds of row are wiring, not work, and are dropped: a gitlink the base
 * did not have (a worktree nested inside this one, which `git add -A` records
 * as an embedded repo), and a `node_modules` symlink into another checkout,
 * which `.gitignore`'s `node_modules/` does not match.
 */
export function parseRawDiff(out: string): Array<{ path: string; src: string; dst: string; status: string; mode: string }> {
  const rows: Array<{ path: string; src: string; dst: string; status: string; mode: string }> = [];
  for (const line of out.split("\n")) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*\t(.+)$/.exec(line);
    if (!m || (m[2] === "160000" && m[1] === "000000")) continue;
    if (m[2] === "120000" && path.basename(m[6]) === "node_modules") continue;
    rows.push({ src: m[3], dst: m[4], status: m[5], path: m[6], mode: m[2] });
  }
  return rows;
}

const ZERO = /^0+$/;
const ZERO_BLOB = "0".repeat(40);

/**
 * Classify one changed file against main's blob for the same path (undefined =
 * main has no such file). "both" may still turn out "absorbed" once the
 * contents are read (absorbedInto).
 */
export function fileVerdict(src: string, dst: string, mainBlob: string | undefined): FileVerdict {
  const worktree = ZERO.test(dst) ? undefined : dst;
  const base = ZERO.test(src) ? undefined : src;
  if (worktree === mainBlob) return "same";
  if (mainBlob === base) return "only";
  return "both";
}

/** Every blob on a ref, path to sha: one call per repo and ref. */
export async function treeBlobs(cwd: string, ref: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const line of (await git(cwd, ["ls-tree", "-r", "--full-tree", ref])).split("\n")) {
    const m = /^\d+ \w+ ([0-9a-f]+)\t(.+)$/.exec(line);
    if (m) map.set(m[2], m[1]);
  }
  return map;
}

/**
 * Write the tree's working state, untracked files included, into a private
 * index, and hand it to `fn`. The worktree's own index is copied, never written.
 */
export async function withWorkingIndex<T>(tree: string, fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cast-land-"));
  try {
    const index = path.join(tmp, "index");
    const own = (await tryGit(tree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]));
    try {
      fs.copyFileSync(own, index);
      // Why: git trusts a cached stat only for entries older than the index
      // file itself. A copy stamped "now" made a same-size edit from the same
      // second as the checkout read as unchanged.
      const { atime, mtime } = fs.statSync(own);
      fs.utimesSync(index, atime, mtime);
    } catch { /* a fresh index is built from scratch */ }
    const env = { GIT_INDEX_FILE: index };
    await git(tree, ["add", "-A", "."], { env });
    return await fn(env);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The tree's own changes as raw diff rows, base to working state. */
export async function treeChanges(tree: string, base: string) {
  return withWorkingIndex(tree, async (env) =>
    parseRawDiff(await git(tree, ["diff", "--cached", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=none", base], { env })),
  );
}

/** Lines shorter than this (braces, blank lines) say nothing about whose change a file holds. */
const MEANINGFUL = 4;
/** Share of the tree's added and removed lines main must agree with for its change to count as absorbed. */
export const ABSORBED_SHARE = 0.9;

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter((l) => l.length >= MEANINGFUL);

/**
 * Whether main already holds the change a tree made to a file: most lines the
 * tree added are in main's version, and most lines it removed are gone from it.
 * Line sets, not a diff: main may have moved or reworded the code around them.
 */
export function absorbedInto(base: string, tree: string, main: string): boolean {
  const baseSet = new Set(lines(base));
  const treeSet = new Set(lines(tree));
  const mainSet = new Set(lines(main));
  const added = [...treeSet].filter((l) => !baseSet.has(l));
  const removed = [...baseSet].filter((l) => !treeSet.has(l));
  const agrees = (hits: number, total: number) => total === 0 || hits / total >= ABSORBED_SHARE;
  if (added.length + removed.length === 0) return true;
  return agrees(added.filter((l) => mainSet.has(l)).length, added.length) &&
    agrees(removed.filter((l) => !mainSet.has(l)).length, removed.length);
}

/** Blobs larger than this are not read; their file stays "both". */
const MAX_BLOB = 2 * 1024 * 1024;

/** Read blobs by sha with one `git cat-file --batch`. Missing, binary or oversized ones are left out; with `exact`, so are those that are not UTF-8, whose text here has lost bytes: a caller that compares or writes back must not have it. */
export async function readBlobs(cwd: string, shas: string[], o: { exact?: boolean } = {}): Promise<Map<string, string>> {
  const wanted = [...new Set(shas.filter((s) => s && !ZERO.test(s)))];
  const out = new Map<string, string>();
  if (wanted.length === 0) return out;
  const child = spawn("git", ["-C", cwd, "cat-file", "--batch"], { stdio: ["pipe", "pipe", "ignore"] });
  const chunks: Buffer[] = [];
  child.stdout!.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve) => child.on("close", () => resolve()));
  child.stdin!.end(wanted.join("\n") + "\n");
  await done;
  const buf = Buffer.concat(chunks);
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const header = buf.subarray(at, nl).toString();
    const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(header);
    if (!m) { at = nl + 1; continue; } // "<sha> missing"
    const size = Number(m[3]);
    const body = buf.subarray(nl + 1, nl + 1 + size);
    if (m[2] === "blob" && size <= MAX_BLOB && !body.subarray(0, 8000).includes(0) && (!o.exact || isUtf8(body))) out.set(m[1], body.toString("utf-8"));
    at = nl + 1 + size + 1;
  }
  return out;
}

function mtime(p: string): number {
  try { return fs.lstatSync(p).mtimeMs; } catch { return 0; }
}

/** The roster row that owns a tree: one whose project path is the tree or inside it, or that names its codecast worktree. */
export function ownerOf(tree: string, roster: RosterRow[]): RosterRow | null {
  const name = /\/\.codecast\/worktrees\/([^/]+)$/.exec(tree)?.[1];
  return roster.find((r) =>
    (r.project_path && (r.project_path === tree || r.project_path.startsWith(`${tree}/`))) ||
    (name && r.worktree_name === name),
  ) ?? null;
}

/** Whether a roster row is still at work: active, and updated within LIVE_OWNER_MS. */
export function ownerIsLive(row: RosterRow, now: number): boolean {
  if (row.status === "completed") return false;
  if (!["working", "dormant", "needs_input", "needs-input"].includes(row.work_state ?? "")) return false;
  return now - (row.updated_at ?? 0) < LIVE_OWNER_MS;
}

export interface VerdictFacts {
  primary: boolean;
  locked: boolean;
  liveOwner: boolean;
  processInside: boolean;
  /** A line run made it: its run files sit under the checkout's run dirs by the tree's name (runDirs.ts lineRunsRoot). */
  run: boolean;
  /** Whether that run is still live on this machine (workflow/liveRuns.ts), or null when that cannot be told. */
  liveRun: boolean | null;
  /** The reason a session gave when it marked the tree held, or null. */
  held: string | null;
  lastActivity: number;
  counts: Record<FileVerdict, number>;
  now: number;
}

/** Why a tree is in use, or null when it is finished. */
export function inUseReason(f: VerdictFacts): string | null {
  const quiet = f.now - f.lastActivity;
  if (f.locked) return "locked worktree";
  if (f.liveOwner) return "its session is still at work";
  if (f.processInside) return "a running process sits in it";
  if (quiet < ACTIVE_MS) return `changed ${Math.round(quiet / 60_000)}m ago`;
  return null;
}

/** The tree's verdict and a line on why. Pure: every git and roster fact comes in. */
export function treeVerdict(f: VerdictFacts): { verdict: TreeVerdict; reason: string } {
  const quiet = f.now - f.lastActivity;
  const inUse = inUseReason(f);
  if (f.primary) return { verdict: "primary", reason: `the repo's main checkout${inUse ? `, in use: ${inUse}` : ""}` };
  const { same, absorbed, only, both } = f.counts;
  const open = `${only} files only it changed, ${both} where main lacks its change`;
  if (f.held !== null) return { verdict: "held", reason: `held: ${f.held}; ${open}` };
  // A live run's tree is the run's, whatever it holds or however long it waited: a run at a hold or a card has no
  // process in it for days, and one whose change reached main another way still runs Eval in it. Released as
  // stale (ct-68695, 8 days at the Eval wallet) or landed (ct-62158), each failed at Eval on a missing workspace.
  if (f.run && f.liveRun !== false) return { verdict: "run", reason: f.liveRun ? `its line run is still live; ${open}` : `a line run's tree, and whether its run is live cannot be told; ${open}` };
  // A run's own work is the run's to ship, while a hand is in it as much as while it waits on a person.
  if (f.run && only + both > 0 && (inUse || quiet < STALE_MS)) return { verdict: "run", reason: `a line run's change, which the run ships after its decision; ${open}` };
  if (inUse) return { verdict: "live", reason: inUse };
  if (same + absorbed + only + both === 0) return { verdict: "empty", reason: "no changes of its own" };
  if (only + both === 0) return { verdict: "landed", reason: `main already holds all ${same + absorbed} files it changed${absorbed ? ` (${absorbed} reworked since)` : ""}` };
  if (quiet >= STALE_MS) return { verdict: "stale", reason: `untouched for ${Math.floor(quiet / 86_400_000)}d; ${open}` };
  if (only > 0) return { verdict: "ready", reason: open };
  return { verdict: "review", reason: open };
}

export interface ScanContext {
  repo: string;
  mainRef: string;
  mainBlobs: Map<string, string>;
  roster: RosterRow[] | null;
  processCwds: string[];
  /** Names that have run files in this checkout: the trees line runs made. */
  runTrees: ReadonlySet<string>;
  /** The trees a live run on this machine works in (worktreeGc.ts runTreesInUseVia), or null when that cannot be told. */
  liveRunTrees: ReadonlySet<string> | null;
  now: number;
}


export async function scanTree(entry: WorktreeEntry, ctx: ScanContext): Promise<TreeReport> {
  const base = await worktreeBase(entry, ctx.mainRef);
  const rows = base ? await treeChanges(entry.path, base) : [];
  const files: TreeFile[] = rows.map((r) => ({ path: r.path, status: r.status, verdict: fileVerdict(r.src, r.dst, ctx.mainBlobs.get(r.path)), src: r.src, dst: r.dst }));

  // The tree's own HEAD reflog: its last checkout or commit HERE. HEAD's commit
  // time would read a tree that never committed as old as the commit it was cut from.
  // %gd with --date=unix is the entry's own time ("HEAD@{1791215272}"); %ct would be the commit's.
  const headTime = Number(/\{(\d+)\}/.exec(await tryGit(entry.path, ["reflog", "-1", "--date=unix", "--format=%gd", "HEAD"]))?.[1]) * 1000 || 0;
  // Not the index's mtime: any `git status` (the daemon's worktree GC runs one) rewrites it.
  const fileTime = Math.max(0, ...files.filter((f) => f.status !== "D").map((f) => mtime(path.join(entry.path, f.path))));
  const lastActivity = Math.min(Date.now(), Math.max(headTime, fileTime));

  const ownerRow = ctx.roster ? ownerOf(entry.path, ctx.roster) : null;
  const vf: VerdictFacts = {
    primary: entry.primary,
    locked: entry.locked,
    liveOwner: !!ownerRow && ownerIsLive(ownerRow, ctx.now),
    processInside: ctx.processCwds.some((c) => c === entry.path || c.startsWith(`${entry.path}/`)),
    run: !entry.primary && ctx.runTrees.has(path.basename(entry.path)),
    liveRun: ctx.liveRunTrees ? ctx.liveRunTrees.has(path.basename(entry.path)) : null,
    held: entry.primary ? null : readHold(entry.path)?.reason ?? null,
    lastActivity,
    counts: { same: 0, absorbed: 0, only: 0, both: 0 },
    now: ctx.now,
  };
  // Reading contents only matters where it can change the verdict: not for a
  // tree in use, nor for one past the stale line, which is released either way.
  if (entry.primary || (!inUseReason(vf) && ctx.now - lastActivity < STALE_MS)) {
    // A file both sides changed is absorbed when main already holds the tree's change.
    const contested = rows.map((r, i) => ({ ...r, i })).filter((r) => files[r.i].verdict === "both" && !ZERO.test(r.dst) && ctx.mainBlobs.has(r.path));
    const blobs = await readBlobs(entry.path, contested.flatMap((r) => [r.src, r.dst, ctx.mainBlobs.get(r.path)!]), { exact: true });
    for (const r of contested) {
      const tree = blobs.get(r.dst);
      const main = blobs.get(ctx.mainBlobs.get(r.path)!);
      const base = ZERO.test(r.src) ? "" : blobs.get(r.src);
      if (tree !== undefined && main !== undefined && base !== undefined && absorbedInto(base, tree, main)) {
        files[r.i].verdict = "absorbed";
      }
    }
  }
  for (const f of files) vf.counts[f.verdict]++;
  const counts = vf.counts;
  const { verdict, reason } = treeVerdict(vf);
  return {
    repo: ctx.repo,
    path: entry.path,
    branch: entry.branch,
    head: entry.head,
    base,
    primary: entry.primary,
    inUse: inUseReason(vf),
    verdict,
    reason,
    lastActivity,
    owner: ownerRow ? { short_id: ownerRow.short_id ?? "", title: ownerRow.title ?? null, work_state: ownerRow.work_state ?? null } : null,
    counts,
    files,
  };
}

/** Every process's working directory; empty when they cannot be read. */
export async function processCwds(): Promise<string[]> {
  return (await readProcessCwds()) ?? [];
}

/**
 * The cwds for a path that deletes a tree: null when they could not be read (no
 * /proc, and lsof timed out, was killed or printed nothing), so the caller keeps the tree rather than read "nobody is
 * in it" from a failed read.
 */
export async function readProcessCwds(): Promise<string[] | null> {
  return (await readProcessCwdEntries())?.map((e) => e.cwd) ?? null;
}

/** Every process's working directory with its pid, from /proc (processCwds.ts), or from one lsof call where there is none; null as readProcessCwds reads it. */
export async function readProcessCwdEntries(): Promise<Array<{ pid: number; cwd: string }> | null> {
  const read = procCwds();
  if (read) return read;
  const parse = (out: string) => {
    const entries: Array<{ pid: number; cwd: string }> = [];
    let pid = 0;
    for (const l of out.split("\n")) {
      if (l.startsWith("p")) pid = Number(l.slice(1));
      else if (l.startsWith("n/")) entries.push({ pid, cwd: l.slice(1) });
    }
    return entries.length ? entries : null;
  };
  try {
    const { stdout } = await execFileAsync("lsof", ["-a", "-d", "cwd", "-Fpn"], { encoding: "utf-8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    return parse(String(stdout));
  } catch (err: any) {
    // lsof exits 1 when some processes cannot be read, with the rest on stdout.
    if (err?.killed || err?.signal) return null;
    return parse(String(err?.stdout ?? ""));
  }
}

/**
 * Every process's full command line, for a path that deletes a tree: a process
 * can run code from a tree it does not sit in (`bun <tree>/script.ts` from
 * another directory). Null when ps fails or prints nothing, as readProcessCwds,
 * and given as long as lsof is there: a read that times out keeps every tree.
 */
export async function readProcessArgs(): Promise<string[] | null> {
  const { readPsRows } = await import("../foreignSessionWriter.js");
  const rows = await readPsRows(30_000).catch(() => []);
  return rows.length ? rows.map((r) => r.args) : null;
}

/** Run `fn` over `items` with at most `limit` in flight, keeping order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

export interface RepoScan {
  repo: string;
  root: string;
  origin: string;
  mainRef: string;
  trees: TreeReport[];
  errors: Array<{ path: string; error: string }>;
}

/** Scan every worktree of one repo. `roster` null means the owner roster could not be read. */
export async function scanRepo(root: string, opts: { roster: RosterRow[] | null; processCwds: string[]; runTreesInUse?: RunTreesInUse; concurrency?: number; fetch?: boolean; now?: number; only?: string[] }): Promise<RepoScan> {
  const origin = await tryGit(root, ["remote", "get-url", "origin"]);
  if (opts.fetch !== false && origin) await waitAtMost(fetchRemote(root, ["--quiet", "origin"]), 60_000);
  const mainRef = await mainRefOf(root);
  const repo = path.basename(root);
  const now = opts.now ?? Date.now();
  const ctx: ScanContext = {
    repo,
    mainRef,
    mainBlobs: await treeBlobs(root, mainRef),
    roster: opts.roster,
    processCwds: opts.processCwds,
    runTrees: (await import("../workflow/runDirs.js")).runTreeNames(root),
    liveRunTrees: opts.runTreesInUse ? await opts.runTreesInUse(root).catch(() => null) : null,
    now,
  };
  // `only`: the named trees and those nested above or below them, whose verdicts decide whether a named one may go.
  const related = (p: string) => !opts.only || opts.only.some((o) => p === o || p.startsWith(`${o}/`) || o.startsWith(`${p}/`));
  const { listWorktrees } = await import("../workspace/acquireLeftovers.js");
  const entries = parseWorktreeList(await listWorktrees(root, 120_000)).filter((e) => e.primary || related(e.path));
  const errors: RepoScan["errors"] = [];
  const trees = (await mapLimit(entries, opts.concurrency ?? 4, (e) =>
    scanTree(e, ctx).catch((err) => { errors.push({ path: e.path, error: String(err?.message ?? err).split("\n")[0] }); return null; }),
  )).filter((t): t is TreeReport => !!t);
  // Only the files a landable tree would land are compared, so read just those.
  const contested = new Set(trees.filter((t) => !t.primary && LANDABLE.has(t.verdict)).flatMap((t) => t.files.filter((f) => f.verdict === "only" || f.verdict === "both").map((f) => f.path)));
  const shas = trees.flatMap((t) => t.files.filter((f) => contested.has(f.path)).flatMap((f) => [f.src, f.dst])).filter((sha): sha is string => !!sha && !ZERO.test(sha));
  relateTrees(trees, await readBlobs(root, [...new Set(shas)], { exact: true }));
  return { repo, root, origin, mainRef, trees, errors };
}

/** Verdicts a deploy lands, and so the ones another tree can supersede or overlap. */
const LANDABLE: ReadonlySet<TreeVerdict> = new Set(["ready", "review"]);

/**
 * Judge the trees against each other, not only against main. Several trees
 * often hold successive versions of the same work (a worker's tree, then an
 * integration tree that merged it); landing each in turn against main, with
 * conflicts kept on both sides, built a main that did not compile (Nov 14:
 * four overlapping cast computer trees landed as one broken release).
 *
 * A landable tree is superseded when another tree changed every file it would
 * land and already holds its change there (the same line test as absorbed),
 * and is at least as recent. Landable trees that change a file differently
 * without either holding the other are listed as overlaps. Mutates `trees`.
 */
export function relateTrees(trees: TreeReport[], blobs: Map<string, string>): void {
  const pending = (t: TreeReport) => t.files.filter((f) => f.verdict === "only" || f.verdict === "both");
  const text = (sha: string | undefined) => (!sha || ZERO.test(sha) ? "" : blobs.get(sha));
  const holds = (mine: TreeFile, theirs: TreeFile | undefined): boolean => {
    if (!theirs || theirs.dst === undefined || mine.dst === undefined) return false;
    if (theirs.dst === mine.dst) return true;
    if (ZERO.test(mine.dst) || ZERO.test(theirs.dst)) return false;
    const base = text(mine.src), tree = text(mine.dst), other = text(theirs.dst);
    return base !== undefined && tree !== undefined && other !== undefined && absorbedInto(base, tree, other);
  };
  // The main checkout counts too: once a deploy applied one tree there, an older copy of the same work reads superseded on the next scan.
  const others = trees.filter((t) => pending(t).length > 0);
  // Newest first, so of two trees holding each other's work the older one is the one that goes.
  const byRecency = [...trees].sort((a, b) => b.lastActivity - a.lastActivity || a.path.localeCompare(b.path));
  for (const t of byRecency) {
    if (t.primary || !LANDABLE.has(t.verdict)) continue;
    const mine = pending(t);
    if (mine.length === 0) continue;
    const newer = others.find((o) => {
      if (o === t || o.verdict === "superseded" || o.lastActivity < t.lastActivity) return false;
      const theirs = new Map(o.files.map((f) => [f.path, f]));
      return mine.every((f) => holds(f, theirs.get(f.path)));
    });
    if (newer) {
      t.verdict = "superseded";
      t.reason = `${newer.path} holds all ${mine.length} of its unlanded files in a newer form; landing this one too would undo that tree's work`;
    }
  }
  const landable = trees.filter((t) => !t.primary && LANDABLE.has(t.verdict));
  for (const t of landable) {
    const mine = pending(t);
    const overlaps = landable
      .filter((o) => o !== t)
      .map((o) => {
        const theirs = new Map(pending(o).map((f) => [f.path, f]));
        return { path: o.path, files: mine.filter((f) => theirs.has(f.path) && theirs.get(f.path)!.dst !== f.dst).map((f) => f.path) };
      })
      .filter((o) => o.files.length > 0);
    if (overlaps.length) {
      t.overlaps = overlaps;
      t.reason += `; overlaps ${overlaps.map((o) => `${o.path} (${o.files.length} files)`).join(", ")}: land one, scan again, then the next`;
    }
  }
}
