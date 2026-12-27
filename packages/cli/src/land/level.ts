/**
 * Level a live checkout onto a new commit without disturbing anyone in it.
 *
 * A shared checkout has many writers and is never clean, so the usual ways of
 * moving it (pull, rebase, stash, reset --hard) either refuse or trample
 * someone's edit. Levelling moves the branch to `target` and touches only the
 * paths that differ between the old HEAD and `target`:
 *
 *   worktree equals target   nothing to write (an edit that already landed)
 *   worktree equals old HEAD write target's version (nobody touched it here)
 *   anything else            three-way merge of old HEAD, worktree and target;
 *                            written when clean, kept as it is when it already
 *                            carries target's change, a conflict otherwise
 *
 * Every other file, dirty or not, is left exactly as it is. Nothing is written
 * until every path has a clean answer, so a conflict leaves the checkout as it
 * was. The branch moves last, by compare-and-swap, once the files and the index
 * hold `target`: a level cut off midway leaves HEAD where it was, so the next
 * level diffs from the same commit and finishes the paths this one left. An
 * agent committing at the same moment wins, and everything the level wrote is
 * put back.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { git, gitTry } from "../wipSnapshot.js";
import { execFileAsync } from "../proc.js";
import { acquireFileLock } from "../lockFile.js";

const NULL_SHA = "0000000000000000000000000000000000000000";
const GITLINK = "160000";
const SYMLINK = "120000";

export interface LevelResult {
  ok: boolean;
  from: string;
  to: string;
  /** Files written with target's version. */
  written: string[];
  /** Files deleted because target deleted them. */
  deleted: string[];
  /** Local edits that already matched target: only the index moved. */
  absorbed: string[];
  /** Local edits merged three-way with target's change. */
  merged: string[];
  /** Local edits that already carry target's change: left exactly as they are. */
  kept: string[];
  /** Paths that need a person or an agent: nothing was written when this is non-empty. */
  conflicts: string[];
  reason?: string;
}

export interface DiffEntry { path: string; srcMode: string; dstMode: string; src: string | null; dst: string | null }

type Action =
  | { kind: "absorb"; entry: DiffEntry }
  | { kind: "keep"; entry: DiffEntry; seen: string | null }
  | { kind: "write"; entry: DiffEntry; seen: string | null }
  | { kind: "merge"; entry: DiffEntry; seen: string | null; content: Buffer };

/**
 * What to do with one path, given what is on disk (`w`) and the content it
 * grew from (`base`); null when only a person can say.
 */
async function decide(root: string, entry: DiffEntry, w: string | null, base: string | null, range: { from: string; to: string }): Promise<Action | null> {
  if (w === entry.dst) return { kind: "absorb", entry };
  // HEAD's own content is untouched here whatever base was recorded for it (a landed copy its session put back).
  if (w === base || w === entry.src) return { kind: "write", entry, seen: w };
  if (!w) return null;
  // Nothing to merge from or to, but an older upstream version is upstream's own work here too, not an edit: a file
  // added upstream since HEAD, then changed again, held a checkout for an hour while its first shipped version sat here.
  if (!base || !entry.dst || entry.dstMode === SYMLINK || entry.srcMode === SYMLINK) {
    return (await upstreamHadBlob(root, range, entry.path, w)) ? { kind: "write", entry, seen: w } : null;
  }
  let current: Buffer;
  try { current = fs.readFileSync(path.join(root, entry.path)); } catch { return null; }
  const merged = await mergeFile(root, base, current, entry.dst);
  if (merged) {
    // The disk already holds target's change under local edits: nothing to write.
    if (merged.equals(current)) return { kind: "keep", entry, seen: w };
    return { kind: "merge", entry, seen: w, content: merged };
  }
  // A copy of a version upstream committed on its way to target is upstream's own older work (an earlier level
  // that raced, a session that landed elsewhere), not an edit: target's version replaces it and history keeps it.
  if (await upstreamHadBlob(root, range, entry.path, w)) return { kind: "write", entry, seen: w };
  // An edit beside upstream's hunk conflicts in a three-way merge even when the disk already carries upstream's change.
  if (await carriesChange(root, base, current, entry.dst)) return { kind: "keep", entry, seen: w };
  return null;
}

/** One `-U0` hunk: the old side's lines [os, oe) became `added` (0-based; an empty range is the gap before line os). */
type Hunk = { os: number; oe: number; added: string[] };

/** `git diff -U0` from `a` to `b`, as hunks; null when git could not say. */
async function hunks(a: string, b: string): Promise<Hunk[] | null> {
  // diff --no-index exits 1 when the files differ, which execFile reports as an error carrying stdout.
  const out = await execFileAsync("git", ["diff", "--no-index", "--no-color", "--no-ext-diff", "--text", "-U0", a, b], { encoding: "utf-8", maxBuffer: BLOB_MAX_BUFFER })
    .then((r) => r.stdout, (e: { code?: number; stdout?: string }) => (e.code === 1 ? e.stdout ?? null : null));
  if (out === null) return null;
  const result: Hunk[] = [];
  let h: Hunk | null = null;
  for (const line of out.split("\n")) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (m) {
      const start = Number(m[1]), count = m[2] === undefined ? 1 : Number(m[2]);
      // With no old lines, the start names the line the new ones follow.
      const from = count ? start - 1 : start;
      result.push((h = { os: from, oe: from + count, added: [] }));
    } else if (h && line.startsWith("+")) h.added.push(line.slice(1));
  }
  return result;
}

/**
 * Whether `current` already carries the change from `base` to `target` beside an edit of its own, so it is kept as it
 * is: target with edits that leave every line target wrote in place and, beside a hunk where target removed lines, add
 * none. An added line there could be an edited copy of what target removed, which no reading of the lines tells from an
 * edit to its neighbour, and keeping it would revert target's change on the next ship with nobody told; a hold reaches
 * a person instead. So the edit is kept beside hunks that only added lines, or when it only deletes lines.
 */
async function carriesChange(cwd: string, base: string, current: Buffer, target: string): Promise<boolean> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-level-"));
  try {
    const [bas, tgt, cur] = ["base", "target", "current"].map((f) => path.join(dir, f));
    fs.writeFileSync(bas, await blobContent(cwd, base));
    fs.writeFileSync(tgt, await blobContent(cwd, target));
    fs.writeFileSync(cur, current);
    // Upstream's hunks read back from target, so in target's lines: [os, oe) is what it wrote (an empty range the gap
    // where it deleted), and `added` the lines it removed.
    const [theirs, local] = await Promise.all([hunks(tgt, bas), hunks(tgt, cur)]);
    if (!theirs?.length || !local) return false;
    return local.every((l) => theirs.every((u) => {
      // Changing or deleting a line upstream wrote drops upstream's change; lines added among them keep it.
      if (l.os < l.oe && l.os < u.oe && u.os < l.oe) return false;
      // Beside or inside a hunk where upstream removed lines, an edit may only delete.
      const touches = l.os <= u.oe && u.os <= l.oe;
      return !touches || !u.added.length || !l.added.length;
    }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether some commit in from..to left `file` with exactly blob `sha`. */
async function upstreamHadBlob(root: string, range: { from: string; to: string }, file: string, sha: string): Promise<boolean> {
  const out = await gitTry(root, ["log", "--raw", "--no-abbrev", "--no-renames", "--format=", `${range.from}..${range.to}`, "--", file]);
  return !!out && out.split("\n").some((l) => l.split(/\s+/)[3] === sha);
}

/**
 * The paths HEAD's own commits (merge-base..from) left with content upstream (merge-base..to) never held: none when
 * every one of them already shipped, whatever sha it shipped under. A file counts as shipped when `to` holds the same
 * blob, or some upstream commit left it with that blob and later work moved it on (a squash, then newer edits). A
 * file HEAD's commits deleted counts when upstream deleted it too.
 */
export async function unshippedPaths(root: string, from: string, to: string): Promise<string[]> {
  const base = await gitTry(root, ["merge-base", from, to]);
  if (!base) return ["(no common history)"];
  const own = await treeDiff(root, base, from);
  const atTo = new Map((await treeDiff(root, base, to)).map((e) => [e.path, e.dst] as const));
  const unshipped: string[] = [];
  for (const e of own) {
    const upstreamNow = atTo.has(e.path) ? atTo.get(e.path)! : e.src;
    if (upstreamNow === e.dst) continue;
    if (e.dst && (await upstreamHadBlob(root, { from: base, to }, e.path, e.dst))) continue;
    unshipped.push(e.path);
  }
  return unshipped;
}

/** `git diff-tree -r -z` between two commits, gitlinks dropped. */
export async function treeDiff(cwd: string, from: string, to: string): Promise<DiffEntry[]> {
  const out = await git(cwd, ["diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", from, to]);
  const parts = out.split("\0");
  const entries: DiffEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i].replace(/^:/, "").split(" ");
    const file = parts[i + 1];
    if (meta.length < 5 || !file) continue;
    const [srcMode, dstMode, src, dst] = meta;
    if (srcMode === GITLINK || dstMode === GITLINK) continue;
    entries.push({ path: file, srcMode, dstMode, src: src === NULL_SHA ? null : src, dst: dst === NULL_SHA ? null : dst });
  }
  return entries;
}

/** The blob each path would have if added now, or null when it is not on disk. */
export async function worktreeBlobs(root: string, paths: string[]): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  const files: string[] = [];
  for (const p of paths) {
    let st: fs.Stats;
    try { st = fs.lstatSync(path.join(root, p)); } catch { result.set(p, null); continue; }
    if (st.isSymbolicLink()) {
      result.set(p, await git(root, ["hash-object", "--stdin"], undefined, fs.readlinkSync(path.join(root, p))));
    } else if (st.isFile()) {
      files.push(p);
    } else {
      result.set(p, null);
    }
  }
  if (files.length) {
    // --stdin-paths applies the repo's clean filters, as `git add` would.
    const out = await git(root, ["hash-object", "--stdin-paths"], undefined, files.join("\n") + "\n");
    const shas = out.split("\n");
    files.forEach((p, i) => result.set(p, shas[i] ?? null));
  }
  return result;
}

// The daemon levels every shared checkout once a minute, so each git call here
// is async: a sync cat-file or merge-file per changed path froze its loop for
// 1 to 4 seconds apiece under load (2026-10-17).
const BLOB_MAX_BUFFER = 256 * 1024 * 1024;

async function blobContent(cwd: string, sha: string): Promise<Buffer> {
  return (await execFileAsync("git", ["-C", cwd, "cat-file", "blob", sha], { encoding: "buffer", maxBuffer: BLOB_MAX_BUFFER })).stdout;
}

/** Three-way merge of one file's text; null when it conflicts. */
async function mergeFile(cwd: string, base: string, current: Buffer, other: string): Promise<Buffer | null> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-level-"));
  try {
    const cur = path.join(dir, "current");
    const bas = path.join(dir, "base");
    const oth = path.join(dir, "other");
    fs.writeFileSync(cur, current);
    fs.writeFileSync(bas, await blobContent(cwd, base));
    fs.writeFileSync(oth, await blobContent(cwd, other));
    // merge-file exits with the conflict count, so any failure means "conflicts".
    return (await execFileAsync("git", ["merge-file", "-p", cur, bas, oth], { encoding: "buffer", maxBuffer: BLOB_MAX_BUFFER }).catch(() => null))?.stdout ?? null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeAtomic(file: string, content: Buffer, mode: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (mode === SYMLINK) {
    try { fs.unlinkSync(file); } catch {}
    fs.symlinkSync(content.toString(), file);
    return;
  }
  const tmp = `${file}.cast-level-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode: mode === "100755" ? 0o755 : 0o644 });
  fs.renameSync(tmp, file);
}

/**
 * A change of mode alone (an executable bit) keeps the blob, so the plan absorbs it and writes nothing: the file takes
 * target's mode when the disk still has the base's, as a clean file takes target's content. A mode changed here stands.
 */
function levelMode(file: string, entry: DiffEntry): void {
  if (!entry.dst || entry.srcMode === entry.dstMode || entry.srcMode === SYMLINK || entry.dstMode === SYMLINK) return;
  let st: fs.Stats;
  try { st = fs.lstatSync(file); } catch { return; }
  if (!st.isFile()) return;
  const exec = (st.mode & 0o100) !== 0;
  const wantExec = entry.dstMode === "100755";
  if (exec === wantExec || exec !== (entry.srcMode === "100755")) return;
  const perms = st.mode & 0o777;
  fs.chmodSync(file, wantExec ? perms | ((perms & 0o444) >> 2) : perms & ~0o111);
}

/** Remove a file and the directories it leaves empty, stopping at the root. */
function removeFile(root: string, rel: string): void {
  const file = path.join(root, rel);
  try { fs.unlinkSync(file); } catch { return; }
  let dir = path.dirname(file);
  while (dir.startsWith(root) && dir !== root) {
    try { fs.rmdirSync(dir); } catch { break; }
    dir = path.dirname(dir);
  }
}

type LevelOptions = { rewritten?: boolean; dryRun?: boolean; from?: string; worktreeBase?: Map<string, string | null>; saved?: Map<string, string | null>; onWrite?: (rel: string) => void };

/**
 * Run `fn` as the only level of the checkout at `cwd`. Git locks each index write separately; this holds the checkout
 * across a level's snapshot, writes and rollback. What a level is worked out from (HEAD, the recorded bases) is read
 * inside `fn`: read before the wait, it describes the checkout as it was before the level ahead moved it.
 */
export async function withLevelLock<T>(cwd: string, fn: (root: string, gitDir: string) => Promise<T>): Promise<T> {
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  const gitDir = await git(root, ["rev-parse", "--absolute-git-dir"]);
  const release = await acquireFileLock(path.join(gitDir, "codecast", "level.lock"), {
    staleMs: Number.POSITIVE_INFINITY, signals: false, what: "cast land level",
  });
  try {
    return await fn(root, gitDir);
  } finally {
    release();
  }
}

/**
 * Move the checkout at `cwd` to `target`. With `rewritten`, the branch's own
 * commits may be absent from target by sha because the caller replayed them
 * into it; without it, target must contain HEAD.
 *
 * `worktreeBase` names, per path, the content the working file grew from
 * when that is not HEAD's: a file frozen and shipped while an agent kept
 * typing descends from the frozen blob, so the merge must start there or
 * every later keystroke reads as a conflict with the shipped version.
 *
 * `from` is the HEAD the caller built `target` and `worktreeBase` on: a
 * checkout that has moved off it is refused, since levelling it would take
 * back whatever moved it.
 *
 * `saved` names, per path, content kept elsewhere (setAside.ts): a file that
 * would conflict takes target's version while its disk still holds exactly that.
 */
export async function levelCheckout(cwd: string, target: string, opts: LevelOptions = {}): Promise<LevelResult> {
  return withLevelLock(cwd, (root) => levelLocked(root, target, opts));
}

/** levelCheckout for a caller already inside withLevelLock. */
export async function levelLocked(root: string, target: string, opts: LevelOptions): Promise<LevelResult> {
  const from = await git(root, ["rev-parse", "HEAD"]);
  const to = await git(root, ["rev-parse", `${target}^{commit}`]);
  const empty: LevelResult = { ok: true, from, to, written: [], deleted: [], absorbed: [], merged: [], kept: [], conflicts: [] };
  if (from === to) return empty;
  if (opts.from && opts.from !== from) return { ...empty, ok: false, reason: `HEAD moved from ${opts.from.slice(0, 9)} to ${from.slice(0, 9)} after ${to.slice(0, 9)} was built, so nothing was written; run again` };
  const branch = await gitTry(root, ["symbolic-ref", "-q", "HEAD"]);
  if (!branch) return { ...empty, ok: false, reason: "HEAD is detached: level moves a branch" };
  if (!opts.rewritten && (await gitTry(root, ["merge-base", "--is-ancestor", from, to])) === null) {
    // Commits upstream holds under other shas (a squash merge, a rebase, a push from a worktree) are shipped work, not
    // HEAD's own: levelling past them loses nothing. Only content upstream never had keeps the branch where it is.
    const unshipped = await unshippedPaths(root, from, to);
    if (unshipped.length) {
      return { ...empty, ok: false, conflicts: unshipped, reason: `HEAD has commits ${to.slice(0, 9)} lacks (${unshipped.length} file(s) whose committed content upstream never held): push or replay them first` };
    }
  }

  const entries = await treeDiff(root, from, to);
  const baseOf = (e: DiffEntry) => (opts.worktreeBase?.has(e.path) ? opts.worktreeBase.get(e.path)! : e.src);
  const plan = async (e: DiffEntry, w: string | null): Promise<Action | null> =>
    (await decide(root, e, w, baseOf(e), { from, to })) ?? (opts.saved?.has(e.path) && opts.saved.get(e.path) === w ? { kind: "write", entry: e, seen: w } : null);
  const seen = await worktreeBlobs(root, entries.map((e) => e.path));
  const actions: Action[] = [];
  const conflicts: string[] = [];
  for (const entry of entries) {
    const a = await plan(entry, seen.get(entry.path) ?? null);
    if (a) actions.push(a);
    else conflicts.push(entry.path);
  }

  const result: LevelResult = {
    ...empty,
    written: actions.filter((a) => a.kind === "write" && a.entry.dst).map((a) => a.entry.path),
    deleted: actions.filter((a) => a.kind === "write" && !a.entry.dst).map((a) => a.entry.path),
    absorbed: actions.filter((a) => a.kind === "absorb").map((a) => a.entry.path),
    kept: actions.filter((a) => a.kind === "keep").map((a) => a.entry.path),
    merged: actions.filter((a) => a.kind === "merge").map((a) => a.entry.path),
    conflicts,
  };
  if (conflicts.length) return { ...result, ok: false, reason: `${conflicts.length} file(s) changed here and in ${to.slice(0, 9)} without a clean merge` };
  if (opts.dryRun) return result;

  // The branch moves last, by compare-and-swap. Moved first, a level cut off midway (a daemon restart, a killed station)
  // left it at `to` over an index and files still at `from`, and since every later level diffs from the new HEAD, none
  // ever came back to those paths: a staged revert of them that outlived every level after it (the intern Mac, Dec 15).
  // Last, a cut leaves at worst some files at `to` with HEAD and the index at `from`, which the next level absorbs. A
  // commit made during the write loses the swap, and everything the level wrote is put back as it was.
  const moveRef = async () => (await gitTry(root, ["update-ref", "-m", `cast land level ${from.slice(0, 9)} -> ${to.slice(0, 9)}`, branch, to, from])) !== null;
  const before = await priorState(root, entries);

  // Files next. Each is re-hashed right before its write; one edited since
  // the plan is decided again from what is on disk now, so a keystroke that
  // lands mid-level is merged, never overwritten.
  const raced: string[] = [];
  for (let a of actions) {
    const file = path.join(root, a.entry.path);
    if (a.kind === "absorb" || a.kind === "keep") { levelMode(file, a.entry); continue; }
    let gaveUp = false;
    for (let attempt = 0; ; attempt++) {
      const current: string | null = (await worktreeBlobs(root, [a.entry.path])).get(a.entry.path) ?? null;
      if (current === a.seen) break;
      const again: Action | null = attempt < 3 ? await plan(a.entry, current) : null;
      if (!again) { raced.push(a.entry.path); gaveUp = true; a = { kind: "keep", entry: a.entry, seen: current }; break; }
      a = again;
      if (a.kind === "absorb" || a.kind === "keep") break;
    }
    // The bytes a lost swap puts back are the file's as this write found it, so an edit merged in during the loop survives.
    if (a.kind === "merge" || a.kind === "write") before.files.set(a.entry.path, fileState(file));
    if (a.kind === "merge") writeAtomic(file, a.content, a.entry.dstMode);
    else if (a.kind === "write") {
      if (a.entry.dst) writeAtomic(file, await blobContent(root, a.entry.dst), a.entry.dstMode);
      else removeFile(root, a.entry.path);
    } else if (!gaveUp) levelMode(file, a.entry);
    if (a.kind === "merge" || a.kind === "write") before.wrote.set(a.entry.path, a.kind === "merge" ? blobSha(a.content) : a.entry.dst);
    opts.onWrite?.(a.entry.path);
  }

  // The index next: target's entry for every path that moved, the rest of the
  // index (and its stat cache) untouched.
  const info = entries.map((e) => (e.dst ? `${e.dstMode} ${e.dst}\t${e.path}` : `0 ${NULL_SHA}\t${e.path}`)).join("\n") + "\n";
  await withIndexLockRetry(() => git(root, ["update-index", "--index-info"], undefined, info));

  // The branch moves only over an index that holds `to` for every path the level moved.
  const off = await indexOffTarget(root, entries);
  if (off.length) {
    await putBack(root, before, from, from);
    return { ...empty, ok: false, conflicts: off, reason: `the index did not take ${to.slice(0, 9)}'s entry for ${off.length} file(s) (another git process wrote it meanwhile), so HEAD stays at ${from.slice(0, 9)} and the files are as they were; run again` };
  }
  if (!(await moveRef())) {
    const now = (await gitTry(root, ["rev-parse", "HEAD"]))?.trim() ?? "";
    await putBack(root, before, from, now);
    return { ...empty, ok: false, reason: `HEAD moved to ${now.slice(0, 9)} while levelling (a commit was made here), so nothing of ${to.slice(0, 9)} was kept: the index and files are as they were, on that commit; run again once it sits on ${to.slice(0, 9)}'s line` };
  }
  await gitTry(root, ["update-index", "-q", "--refresh"]);

  if (raced.length) return { ...result, ok: false, conflicts: raced, reason: `${raced.length} file(s) kept changing during the level; their edits stand but lack ${to.slice(0, 9)}'s change` };
  return result;
}

/** Pathspec bytes per git call: far under ARG_MAX (1 MB on macOS, 2 MB on Linux) with room for the environment. */
const PATHSPEC_BATCH_BYTES = 128 * 1024;

/** `paths` cut into runs whose pathspec bytes each fit one git command line. */
export function pathBatches(paths: string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let bytes = 0;
  for (const p of paths) {
    const size = Buffer.byteLength(p) + 1;
    if (batch.length && bytes + size > PATHSPEC_BATCH_BYTES) { batches.push(batch); batch = []; bytes = 0; }
    batch.push(p);
    bytes += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/**
 * `git -C root <args> -- <paths>` over batches of paths that each fit a command line, outputs joined in order. A big
 * jump moves tens of thousands of paths, and one command line holding them all fails E2BIG. Only for commands whose
 * output is one record per path (ls-files, ls-tree), where running batches apart and joining them answers the same.
 * Throws when any batch fails.
 */
export async function gitOverPaths(root: string, args: string[], paths: string[]): Promise<string> {
  let out = "";
  for (const batch of pathBatches(paths)) {
    out += (await execFileAsync("git", ["-C", root, ...args, "--", ...batch], { encoding: "utf-8", maxBuffer: BLOB_MAX_BUFFER })).stdout;
  }
  return out;
}

/** A blob's object id, as git names the bytes (what `worktreeBlobs` reads back from disk). */
const blobSha = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/** What a level changed, so a lost swap puts it back: each written file's bytes as its write found them, and the index entries. */
type Prior = { files: Map<string, { link: string } | { bytes: Buffer; mode: number } | null>; index: string; paths: string[]; wrote: Map<string, string | null> };

function fileState(file: string): { link: string } | { bytes: Buffer; mode: number } | null {
  let st: fs.Stats | null = null;
  try { st = fs.lstatSync(file); } catch {}
  return !st ? null : st.isSymbolicLink() ? { link: fs.readlinkSync(file) } : { bytes: fs.readFileSync(file), mode: st.mode & 0o777 };
}

async function priorState(root: string, entries: DiffEntry[]): Promise<Prior> {
  const files: Prior["files"] = new Map();
  const paths = entries.map((e) => e.path);
  const index = await gitOverPaths(root, ["ls-files", "-s", "-z"], paths.map((p) => `:(literal)${p}`));
  return { files, index, paths, wrote: new Map() };
}

/**
 * Put back what a level wrote once a commit made meanwhile (`from` to `now`) won the swap: a file still as the
 * level left it gets its old bytes, then the index entries. A file that commit touched is the person's and stays as it
 * is, whatever its bytes (a commit can take the level's own write): its index entry becomes the commit's, never the
 * level's or the one before it, so nothing reverts the commit.
 */
async function putBack(root: string, prior: Prior, from: string, now: string): Promise<void> {
  const touched = new Set((now ? (await gitTry(root, ["diff", "--name-only", "--no-renames", "-z", from, now])) ?? "" : "").split("\0").filter(Boolean));
  for (const [rel, wrote] of prior.wrote) {
    if (touched.has(rel)) continue;
    if (((await worktreeBlobs(root, [rel])).get(rel) ?? null) !== wrote) continue;
    const file = path.join(root, rel);
    const was = prior.files.get(rel) ?? null;
    if (!was) { removeFile(root, rel); continue; }
    if ("link" in was) { try { fs.unlinkSync(file); } catch {} fs.symlinkSync(was.link, file); continue; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, was.bytes);
    fs.chmodSync(file, was.mode);
  }
  // Each entry as `mode sha<TAB>path`: the index's from before the level (ls-files -s), the commit's for what it touched (ls-tree).
  const entriesOf = (out: string) => new Map(out.split("\0").filter(Boolean).map((l) => {
    const [meta, p] = [l.slice(0, l.indexOf("\t")), l.slice(l.indexOf("\t") + 1)];
    const f = meta.split(" ");
    return [p, `${f[0]} ${f.length === 3 && f[1] === "blob" ? f[2] : f[1]}`] as const;
  }));
  const before = entriesOf(prior.index);
  const mine = prior.paths.filter((p) => touched.has(p));
  const committed = mine.length ? entriesOf(await gitOverPaths(root, ["ls-tree", "-z", now], mine).catch(() => "")) : new Map<string, string>();
  const lines = prior.paths.map((p) => `${(touched.has(p) ? committed : before).get(p) ?? `0 ${NULL_SHA}`}\t${p}`);
  await withIndexLockRetry(() => git(root, ["update-index", "--index-info"], undefined, lines.join("\n") + "\n"));
}

/**
 * The paths whose index entry is not `to`'s (mode and blob at stage 0, or no entry where `to` deleted the file): empty
 * when the index agrees with `to` on everything the level moved.
 */
export async function indexOffTarget(root: string, entries: DiffEntry[]): Promise<string[]> {
  if (!entries.length) return [];
  const out = await gitOverPaths(root, ["ls-files", "-s", "-z"], entries.map((e) => `:(literal)${e.path}`));
  const held = new Map<string, string[]>();
  for (const l of out.split("\0").filter(Boolean)) {
    const tab = l.indexOf("\t");
    const p = l.slice(tab + 1);
    held.set(p, [...(held.get(p) ?? []), l.slice(0, tab)]);
  }
  return entries.filter((e) => {
    const h = held.get(e.path) ?? [];
    return e.dst ? !(h.length === 1 && h[0] === `${e.dstMode} ${e.dst} 0`) : h.length > 0;
  }).map((e) => e.path);
}

/** Retry `fn` while another git process holds an index lock (the daemon snapshots the same checkouts). */
export async function withIndexLockRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= 40 || !/index\.lock/.test(String((err as Error)?.message ?? err))) throw err;
      await new Promise((r) => setTimeout(r, 100 + attempt * 50));
    }
  }
}
