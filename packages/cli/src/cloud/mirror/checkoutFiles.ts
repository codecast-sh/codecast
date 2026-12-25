/** What git and the disk say about the files of a checkout the mirror writes into. */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { execFile } from "../../proc.js";
import type { StampFile } from "./apply.js";

const execFileAsync = promisify(execFile);

export function readIfRegular(abs: string): Buffer | null {
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return null;
  return fs.readFileSync(abs);
}

const hashChunk = Buffer.allocUnsafe(64 * 1024);
export function hashIfRegular(abs: string): string | null {
  if (!fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile()) return null;
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(fd).isFile()) return null;
    const hash = createHash("sha256");
    for (;;) {
      const size = fs.readSync(fd, hashChunk, 0, hashChunk.length, null);
      if (!size) return hash.digest("hex");
      hash.update(hashChunk.subarray(0, size));
    }
  } finally { fs.closeSync(fd); }
}

/** Whether a folder between the project root and `rel` is a symlink. */
export function throughSymlink(home: string, project: string, rel: string): boolean {
  const parts = path.posix.relative(project, rel).split("/").slice(0, -1);
  let at = path.join(home, project);
  for (const part of parts) {
    at = path.join(at, part);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

export async function cleanTrackedFiles(root: string): Promise<Map<string, { hash: string; mode: string }>> {
  try {
    const options = { encoding: "utf8" as const, timeout: 20_000, maxBuffer: 64 * 1024 * 1024 };
    const [head, index] = await Promise.all([
      execFileAsync("git", ["-C", root, "ls-tree", "-r", "-z", "HEAD"], options),
      execFileAsync("git", ["-C", root, "ls-files", "--stage", "-z"], options),
    ]);
    const staged = new Set(index.stdout.split("\0"));
    const out = new Map<string, { hash: string; mode: string }>();
    for (const row of head.stdout.split("\0")) {
      const match = /^(100(?:644|755)) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(row);
      if (match && staged.has(`${match[1]} ${match[2]} 0\t${match[3]}`)) out.set(match[3]!, { hash: match[2]!, mode: match[1]! });
    }
    return out;
  } catch {
    return new Map();
  }
}

export function matchesGitBlob(bytes: Buffer, mode: number, tracked: { hash: string; mode: string } | undefined): boolean {
  if (!tracked || !!(mode & 0o111) !== (tracked.mode === "100755")) return false;
  return createHash(tracked.hash.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === tracked.hash;
}

type GitEntry = { hash: string; mode: string };
interface CheckoutIndex { head: Map<string, GitEntry>; index: Map<string, GitEntry[]> }
/** The committed version of a file: the checkout that tracks it, its path there, and its blob. */
export interface CommittedFile extends GitEntry { root: string; path: string }

export type Tracking =
  /** No checkout around the path tracks it. */
  | { state: "untracked" }
  /** A folder inside a checkout on the way to it is a link: the path is another file's second name. */
  | { state: "linked" }
  /** Git tracks it. `committed` is absent when HEAD does not settle what the file should be: staged work, a merge, a file not committed yet, two checkouts that disagree. */
  | { state: "tracked"; committed?: CommittedFile }
  /** A checkout around it would not answer, so nobody knows. */
  | { state: "unreadable"; error: string };

/** Git run on one checkout and no other: a broken .git must fail here, never answer for the repo around it. */
function checkoutGit(root: string, args: string[], timeout = 20_000) {
  const { GIT_DIR: _d, GIT_WORK_TREE: _w, GIT_INDEX_FILE: _i, GIT_PREFIX: _p, ...env } = process.env;
  return execFileAsync("git", ["-C", root, ...args], {
    encoding: "utf8" as const, timeout, maxBuffer: 256 * 1024 * 1024,
    env: { ...env, GIT_CEILING_DIRECTORIES: path.dirname(root), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  });
}

const failureLine = (err: unknown) => {
  const e = err as { stderr?: string; message?: string };
  return (e.stderr?.trim() || e.message || String(err)).split("\n")[0]!.slice(0, 200);
};

/** The tree HEAD names. A repository with no commit yet has none, which is an answer; any other failure is not. */
async function headTree(root: string): Promise<{ stdout: string }> {
  try {
    return await checkoutGit(root, ["ls-tree", "-r", "-z", "HEAD"]);
  } catch (err) {
    const { stdout } = await checkoutGit(root, ["status", "--porcelain=v2", "--branch", "--untracked-files=no"]);
    if (/^# branch\.oid \(initial\)$/m.test(stdout) && !/^# branch\.head \(unknown\)$/m.test(stdout)) return { stdout: "" };
    throw err;
  }
}

async function readCheckout(root: string): Promise<CheckoutIndex> {
  const [tree, staged] = await Promise.all([headTree(root), checkoutGit(root, ["ls-files", "--stage", "-z"])]);
  const head: CheckoutIndex["head"] = new Map();
  const index: CheckoutIndex["index"] = new Map();
  for (const row of tree.stdout.split("\0")) {
    const m = /^(\d+) \w+ ([a-f0-9]+)\t([\s\S]+)$/.exec(row);
    if (m) head.set(m[3]!, { mode: m[1]!, hash: m[2]! });
  }
  for (const row of staged.stdout.split("\0")) {
    const m = /^(\d+) ([a-f0-9]+) (\d)\t([\s\S]+)$/.exec(row);
    // A conflicted path has several stages and none is the file's settled version.
    if (m) index.set(m[4]!, [...(index.get(m[4]!) ?? []), { mode: m[3] === "0" ? m[1]! : "", hash: m[2]! }]);
  }
  return { head, index };
}

const foldName = (name: string) => name.normalize("NFC").toLowerCase();

/** What git says about the files under one home, each checkout read once. */
export class CheckoutTracking {
  private readonly checkouts = new Map<string, Promise<CheckoutIndex | string>>();
  private readonly folded = new Map<string, Map<string, string[]>>();
  constructor(private readonly home: string) {}

  /**
   * Whether git tracks a home-relative path. Every checkout around it is asked,
   * not only the nearest: a stray .git in a subfolder of a repo knows nothing
   * of the files the repo tracks there, and a worktree or a nested clone knows
   * files the repo around it does not.
   */
  async of(rel: string): Promise<Tracking> {
    const { roots, linked } = this.around(rel);
    if (linked) return { state: roots.length ? "linked" : "untracked" };
    const versions: Array<CommittedFile | undefined> = [];
    for (const root of roots) {
      if (!this.checkouts.has(root)) this.checkouts.set(root, readCheckout(root).catch(failureLine));
      const read = await this.checkouts.get(root)!;
      if (typeof read === "string") return { state: "unreadable", error: `git cannot read the checkout ${path.relative(this.home, root) || "~"}: ${read}` };
      const name = this.nameIn(root, read, path.relative(root, path.join(this.home, rel)).split(path.sep).join("/"));
      if (name === null) continue;
      const head = read.head.get(name);
      const staged = read.index.get(name);
      versions.push(head && staged?.length === 1 && staged[0]!.hash === head.hash && staged[0]!.mode === head.mode ? { ...head, root, path: name } : undefined);
    }
    if (!versions.length) return { state: "untracked" };
    const last = versions[versions.length - 1];
    return { state: "tracked", ...(last && versions.every((v) => v?.hash === last.hash && v.mode === last.mode) ? { committed: last } : {}) };
  }

  /** The checkouts around a path, outermost first, and whether a folder on the way to it is a link. */
  private around(rel: string): { roots: string[]; linked: boolean } {
    const roots: string[] = [];
    const parts = rel.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) return { roots, linked: false };
    let dir = this.home;
    for (let i = 0; ; i++) {
      if (fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })) roots.push(dir);
      if (i === parts.length - 1) break;
      dir = path.join(dir, parts[i]!);
      const st = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) return { roots, linked: true };
      if (!st?.isDirectory()) break;
    }
    return { roots, linked: false };
  }

  /**
   * Whether `bytes`, found at a path the mirror has not written, is work only
   * the host has: anything in a checkout that is not exactly what it has
   * committed, a file git does not track and one it cannot answer for included.
   * A home folder that is itself a checkout is different: most of what is in it
   * is untracked configuration the mirror is there to bring, so a file git says
   * it does not track does not count, and settings files are merged as on any
   * other host.
   */
  async holdsHostWork(rel: string, bytes: Buffer, merges: boolean): Promise<boolean> {
    const { roots } = this.around(rel);
    if (!roots.length) return false;
    const git = await this.of(rel);
    if (git.state === "linked") return false;
    if (roots.every((root) => root === this.home) && (merges || git.state === "untracked")) return false;
    const abs = path.join(this.home, rel);
    // Reading the checkout took a moment; an edit saved meanwhile is work too.
    const mode = fs.lstatSync(abs, { throwIfNoEntry: false })?.mode;
    if (mode === undefined || !readIfRegular(abs)?.equals(bytes)) return true;
    return !matchesGitBlob(bytes, mode, git.state === "tracked" ? git.committed : undefined);
  }

  /** The name git has for a path, which on a disk that ignores case (a Mac's) may be spelled otherwise: `claude.md` is the tracked `CLAUDE.md`. */
  private nameIn(root: string, read: CheckoutIndex, name: string): string | null {
    if (read.index.has(name) || read.head.has(name)) return name;
    let folded = this.folded.get(root);
    if (!folded) {
      this.folded.set(root, folded = new Map());
      for (const known of new Set([...read.index.keys(), ...read.head.keys()])) folded.set(foldName(known), [...(folded.get(foldName(known)) ?? []), known]);
    }
    const mine = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    return folded.get(foldName(name))?.find((known) => {
      const theirs = fs.lstatSync(path.join(root, known), { throwIfNoEntry: false });
      return mine ? theirs?.ino === mine.ino && theirs.dev === mine.dev : false;
    }) ?? null;
  }
}

/** Whether the mirror wrote what is at `dest`, by the entries of its last stamp. */
export function wroteTo(dest: string, bytes: Buffer, mode: number, entries: Record<string, StampFile> = {}): boolean {
  const sha = createHash("sha256").update(bytes).digest("hex");
  return Object.entries(entries).some(([rel, e]) => (e.alias ?? rel) === dest && !e.left && !e.removed && e.written === sha && !!(mode & 0o111) === (e.mode === "0700"));
}

/** Whether a file kept as the host's work no longer is: committing it, or undoing a chmod, changes no byte. */
export async function keptWorkSettled(home: string, entries: Record<string, StampFile>, destOf: (rel: string, kind: StampFile["kind"]) => string, merges: (kind: StampFile["kind"]) => boolean): Promise<boolean> {
  const checkouts = new CheckoutTracking(home);
  for (const [rel, info] of Object.entries(entries)) {
    if (!info.left?.work || info.held) continue;
    const dest = destOf(rel, info.kind);
    const now = readIfRegular(path.join(home, dest));
    if (!now || !await checkouts.holdsHostWork(dest, now, merges(info.kind))) return true;
  }
  return false;
}

/** A file to put back, and whether it still is what the caller judged: asked again just before it is replaced. */
export interface Restore { rel: string; committed: CommittedFile; unchanged: () => boolean }
export interface RestoreOutcome { restored: string[]; changed: string[]; failed: Array<{ path: string; error: string }> }

/**
 * What becomes of a tracked file outside every registered project once the
 * laptop stops sending it: back to the committed version when it still holds
 * exactly what the mirror wrote, left to the host otherwise. `target` is where
 * the entry `rel` was written. "forget" needs no word to anyone: the host
 * deleted the file and that stands, or it already is the committed version.
 */
export function judgeTracked(home: string, rel: string, target: string, info: Pick<StampFile, "written" | "mode" | "removed" | "host_edited">, git: Tracking): Restore | "release" | "host-edited" | "forget" {
  const abs = path.join(home, target);
  const executable = () => !!(fs.statSync(abs).mode & 0o100);
  const now = readIfRegular(abs);
  if (now === null) return "forget";
  const committed = git.state === "tracked" ? git.committed : undefined;
  const unchanged = () => !info.removed && !info.host_edited && hashIfRegular(abs) === info.written && executable() === (info.mode === "0700");
  if (unchanged()) return committed ? { rel, committed, unchanged } : "release";
  return matchesGitBlob(now, fs.statSync(abs).mode, committed) ? "forget" : "host-edited";
}

/**
 * Put files back to the version their checkout has committed. Git writes the
 * versions out itself, into a folder of our own, so line endings, filters and
 * modes are what a checkout gives; each is then renamed over the old file. The
 * index is not touched. A file git cannot produce stays as it is.
 */
export async function restoreCommitted(files: readonly Restore[]): Promise<RestoreOutcome> {
  const out: RestoreOutcome = { restored: [], changed: [], failed: [] };
  for (const root of new Set(files.map((f) => f.committed.root))) {
    const mine = files.filter((f) => f.committed.root === root);
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "cast-mirror-head-"));
    try {
      const failures = new Map<string, string>();
      // In groups, so a long list still fits a command line.
      for (let i = 0; i < mine.length; i += 200) {
        const group = mine.slice(i, i + 200).map((f) => f.committed.path);
        // A run that failed may have left a file half written, so none of its group is used.
        await checkoutGit(root, ["checkout-index", "-f", `--prefix=${staging}/`, "--", ...group], 120_000)
          .catch((err) => { for (const name of group) failures.set(name, failureLine(err)); });
      }
      for (const file of mine) {
        const from = path.join(staging, file.committed.path);
        const dest = path.join(root, file.committed.path);
        let temp: string | undefined;
        try {
          const st = fs.lstatSync(from, { throwIfNoEntry: false });
          const failure = failures.get(file.committed.path) ?? (st ? undefined : "git wrote nothing");
          if (!st || failure) throw new Error(failure);
          temp = fs.mkdtempSync(path.join(path.dirname(dest), ".cast-mirror-"));
          const ready = path.join(temp, "file");
          if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), ready);
          else { fs.copyFileSync(from, ready); fs.chmodSync(ready, st.mode & 0o777); }
          if (!file.unchanged()) { out.changed.push(file.rel); continue; }
          fs.renameSync(ready, dest);
          out.restored.push(file.rel);
        } catch (err) {
          out.failed.push({ path: file.rel, error: `its committed version cannot be read: ${failureLine(err)}` });
        } finally { if (temp) fs.rmSync(temp, { recursive: true, force: true }); }
      }
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  }
  return out;
}
