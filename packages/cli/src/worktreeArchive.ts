/**
 * Old worktrees with leftover work: record what a tree holds, check the record against it, remove the tree, and bring
 * it back on one command.
 *
 * The content rule (worktreeGc.ts) keeps every tree that holds anything main lacks, for good. On a cloud host those are
 * nearly all of them: each a checkout and its installs, several gigabytes, for a few kilobytes of leftovers. When a host
 * turns this on (workspace/treePolicy.ts `archive`), its disk sweep hands over the trees nobody uses, and one unused for
 * `idle_days` goes this way.
 *
 * What is recorded, and where:
 *
 *   refs/codecast/kept/<name>/<stamp>   a commit whose tree is the working files as their raw bytes, and whose parents
 *                                       are HEAD, a commit of the index (what was staged), and every commit only the
 *                                       tree's own reflog still names
 *   ~/.codecast/kept-trees/<id>/        manifest.json, and files/ with whatever must not be in git; 700 and 600
 *
 * No secret goes into the ref. A file git ignores is never put in git, whatever it is: that is what the ignore says.
 * Neither is a changed or untracked file that is named or reads like a credential (secretPatterns.ts, and the shapes
 * transcript redaction knows). Both kinds go to the store, as plain copies. A secret already staged or committed here
 * cannot be taken out without changing the work, so that tree stays. What no pattern knows (a password in prose, in a
 * file git does not ignore) can reach the ref; it is a local ref no plain push, `--all` or `--tags` sends, and a
 * repository whose remote is set to push every ref has no tree archived.
 *
 * Installs and caches are left out: a folder with a known name (REBUILDABLE) only when git ignores it whole.
 *
 * Anything this cannot record or check keeps the tree, with the reason: a half done rebase, a nested repository, a
 * socket, an unreadable file, a lock, too much to copy. Every file is read and hashed here, never taken from git's stat
 * cache; the finished record is read back and compared with the tree; and the comparison runs once more after the tree
 * was renamed into the trash, where a difference puts it back. Then only does its delete start.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SECRET_SHAPES } from "@codecast/shared/contracts/secretShapes";
import { SYNC_REBUILT_DIRS } from "./cloud/syncSide.js";
import { codecastPath, homeDir } from "./codecastDir.js";
import { readHold, treeGitDir } from "./land/hold.js";
import { mapLimit } from "./land/scan.js";
import { MERGED_REF_PREFIX } from "./mergeBack.js";
import { spawn } from "./proc.js";
import { isCredentialFilePath, liveVendorToken, PRIVATE_KEY_RE } from "./secretPatterns.js";
import { readState, writeState, type PersistedWorkspaceState } from "./workspace/contract.js";
import { moveDir, NESTED_TREE_ROOTS, readTreeProcesses } from "./workspace/destroyGuard.js";
import { heldReason } from "./workspace/treePolicy.js";
import { TRASH_PREFIX, WORKTREES_DIR } from "./workspace/trash.js";
import { withWorktreeAdd } from "./workspace/worktreeAdd.js";
import { lockHolds, releaseTree, treeLock, type GcVerdict } from "./worktreeGc.js";

export const KEPT_REF_PREFIX = "refs/codecast/kept/";
export const keptStore = (id = "") => codecastPath("kept-trees", id);

/** More leftovers than this and a person decides: copying them would cost the room the removal is for. */
export const MAX_RECORD_BYTES = 1024 * 1024 * 1024;
/** Room that must be left on the disk once the leftovers are copied. */
const DISK_FLOOR_BYTES = 1024 * 1024 * 1024;
/** Above this an uncommitted file goes to the store unread for secrets, and a commit that adds one keeps the tree. */
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const DAY_MS = 86_400_000;

/** Folder names an install or a build makes again. The three left out of the sync's list also hold state no build remakes (a local database, pulled env files). */
const REBUILDABLE = new Set(SYNC_REBUILT_DIRS.filter((d) => ![".vercel", ".wrangler", ".terraform"].includes(d)));

class Unrecordable extends Error {}
class NoRoom extends Unrecordable { constructor(why: string, readonly needs: number) { super(why); } }
const stay = (why: string): never => { throw new Unrecordable(why); };

type FileState = { mode: "100644" | "100755" | "120000"; oid: string; bytes: number; perm: number };
type Entry = { path: string; mode: string; oid: string };
type StoredFile = FileState & { path: string; link?: string };
export type Manifest = {
  v: 1; id: string; name: string; repoRoot: string; path: string; branch: string | null; head: string; format: string;
  reason: string; at: string; host: string;
  /** Files kept beside this manifest, over whatever the commit holds at their paths. */
  store: StoredFile[];
  /** Permissions of the changed files the commit holds: git keeps only the executable bit. */
  perms: Record<string, number>;
  emptyDirs: string[];
  /** Installs and caches left out. */
  skipped: string[];
  workspace: PersistedWorkspaceState | null;
};
export type Survey = {
  head: string; branch: string | null; format: string;
  files: Map<string, FileState>;
  headFiles: Map<string, Entry>;
  toGit: string[]; toStore: string[]; deleted: string[]; emptyDirs: string[]; skipped: string[];
  /** Commits only the tree's own reflog names. */
  lost: string[];
  /** What the tree's git directory said, to tell later that nothing moved. */
  gitState: string;
  bytes: number; lastUsed: number;
};

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

function gitBuffer(cwd: string, args: string[], o: { input?: string | Buffer; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<Buffer> {
  // Reading a tree never writes its index or starts a file watcher, and a hook's GIT_DIR must not point elsewhere.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_PREFIX"]) delete env[k];
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], { env: { ...env, ...o.env }, stdio: ["pipe", "pipe", "pipe"], timeout: o.timeoutMs ?? 300_000 });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on("data", (d: Buffer) => out.push(d));
    child.stderr!.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git ${args[0]}: ${Buffer.concat(err).toString().trim().split("\n").pop() || `exit ${code}`}`)));
    child.stdin!.on("error", () => { /* it exited before reading: its status answers */ });
    child.stdin!.end(o.input ?? "");
  });
}
const git = async (cwd: string, args: string[], o: Parameters<typeof gitBuffer>[2] = {}) => (await gitBuffer(cwd, args, o)).toString("utf-8").trim();
const gitTry = (cwd: string, args: string[]) => git(cwd, args).catch(() => null);

/** NUL-separated names. One that is not UTF-8, or holds a newline, would come back as another name. */
async function names(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string[]> {
  const list = (await gitBuffer(cwd, args, { env })).toString("utf-8").split("\0").filter(Boolean);
  for (const n of list) checkName(n);
  return list;
}
function checkName(name: string): void {
  if (/[\n\r\uFFFD]/.test(name)) stay(`a file name cannot be recorded exactly: ${JSON.stringify(name).slice(0, 120)}`);
}

async function lsTree(cwd: string, ref: string): Promise<Map<string, Entry>> {
  return new Map((await names(cwd, ["ls-tree", "-r", "-z", "--full-tree", ref])).map((l) => {
    const m = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(l)!;
    return [m[3], { path: m[3], mode: m[1], oid: m[2] }] as const;
  }));
}

/** Read blobs one after another, so a large set is never in memory at once. */
async function eachBlob(cwd: string, oids: readonly string[], fn: (oid: string, body: Buffer) => void | Promise<void>): Promise<void> {
  const wanted = [...new Set(oids)];
  if (!wanted.length) return;
  const sizes = new Map((await git(cwd, ["cat-file", "--batch-check"], { input: `${wanted.join("\n")}\n` })).split("\n").map((l) => { const [oid, type, size] = l.split(" "); return [oid, type === "blob" ? Number(size) : -1] as const; }));
  for (let at = 0; at < wanted.length;) {
    const some: string[] = [];
    for (let room = MAX_SCAN_BYTES; at < wanted.length && (!some.length || room > 0); at++) { some.push(wanted[at]); room -= sizes.get(wanted[at]) ?? 0; }
    const out = await gitBuffer(cwd, ["cat-file", "--batch"], { input: `${some.join("\n")}\n` });
    let pos = 0;
    for (const oid of some) {
      const nl = out.indexOf(10, pos);
      const [, type, size] = out.subarray(pos, nl).toString().split(" ");
      if (type !== "blob") throw new Error(`git has no file content ${oid.slice(0, 10)}`);
      await fn(oid, out.subarray(nl + 1, nl + 1 + Number(size)));
      pos = nl + 1 + Number(size) + 1;
    }
  }
}

const blobOid = (format: string, body: Buffer) => createHash(format).update(`blob ${body.length}\0`).update(body).digest("hex");

/** A file's git id over its raw bytes, streamed: git's own filters and stat cache play no part. */
async function hashFile(file: string, bytes: number, format: string): Promise<string> {
  if (bytes <= 4 * 1024 * 1024) {
    const body = await fsp.readFile(file);
    if (body.length !== bytes) throw new Error(`${file} changed while it was read`);
    return blobOid(format, body);
  }
  const h = createHash(format).update(`blob ${bytes}\0`);
  let read = 0;
  for await (const chunk of fs.createReadStream(file)) { h.update(chunk as Buffer); read += (chunk as Buffer).length; }
  if (read !== bytes) throw new Error(`${file} changed while it was read`);
  return h.digest("hex");
}

// ---------------------------------------------------------------------------
// secrets
// ---------------------------------------------------------------------------

const SECRET_NAME_RE = /secret|credential|passw|token|api[-_]?key|private[-_]?key|service[-_]?account|^id_(?:rsa|dsa|ecdsa|ed25519)/i;
const EXAMPLE_RE = /\.(?:example|sample|template|dist|defaults?)$/i;
const readsLikeSecret = (text: string) => PRIVATE_KEY_RE.test(text) || /:\/\/[^/\s:@]+:[^/\s@]+@/.test(text) || SECRET_SHAPES.some((s) => text.search(s.re) >= 0);

/** Whether an uncommitted file is kept out of git, its working copy and its staged one alike. Wide on purpose: the store keeps it just as well. */
const keptOutOfGit = (rel: string, body: Buffer) => isCredentialFilePath(rel) || SECRET_NAME_RE.test(path.posix.basename(rel)) || readsLikeSecret(body.toString("latin1"));

/** Whether a committed file holds a live credential. Narrow, as `cast ship checkout` judges it: such a tree stays. */
function committedSecret(rel: string, body: Buffer): boolean {
  if (isCredentialFilePath(rel) && !EXAMPLE_RE.test(rel)) return true;
  const text = body.toString("latin1");
  return PRIVATE_KEY_RE.test(text) || liveVendorToken(text) !== null;
}

// ---------------------------------------------------------------------------
// reading a tree
// ---------------------------------------------------------------------------

/** Every file on disk under `tree` but its .git and `skip`, hashed; throws on anything that is no file, link or folder. `known` files are taken at their given id, unread. */
async function readDisk(tree: string, format: string, skip: (rel: string, isDir: boolean) => boolean, known?: ReadonlyMap<string, Entry>): Promise<{ files: Map<string, FileState>; emptyDirs: string[] }> {
  const found: Array<{ rel: string; link: boolean }> = [];
  const emptyDirs: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    const entries = await fsp.readdir(path.join(tree, rel), { withFileTypes: true });
    if (rel && !entries.length) emptyDirs.push(rel);
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (r === ".git") continue;
      checkName(r);
      if (skip(r, e.isDirectory())) continue;
      if (e.name === ".git") stay(`${rel} is a repository of its own`);
      if (e.isDirectory()) await walk(r);
      else if (e.isFile() || e.isSymbolicLink()) found.push({ rel: r, link: e.isSymbolicLink() });
      else stay(`${r} is a socket, pipe or device, which cannot be recorded`);
    }
  };
  await walk("");
  const states = await mapLimit(found, 8, async ({ rel, link }): Promise<readonly [string, FileState]> => {
    const file = path.join(tree, rel);
    const st = await fsp.lstat(file);
    if (link) {
      const target = await fsp.readlink(file, { encoding: "buffer" });
      return [rel, { mode: "120000", oid: blobOid(format, target), bytes: target.length, perm: 0o777 }];
    }
    return [rel, { mode: st.mode & 0o100 ? "100755" : "100644", oid: known?.get(rel)?.oid ?? await hashFile(file, st.size, format), bytes: st.size, perm: st.mode & 0o7777 }];
  });
  return { files: new Map(states), emptyDirs };
}

/** HEAD, the index and the reflog as bytes: any git command that moved the tree changes one of them. */
function gitStateOf(gitDir: string): string {
  const h = createHash("sha256");
  for (const f of ["HEAD", "index", "logs/HEAD"]) {
    try { h.update(`${f}\0`).update(fs.readFileSync(path.join(gitDir, f))); } catch { h.update("none"); }
  }
  return h.digest("hex");
}

const mtime = (p: string) => { try { return fs.lstatSync(p).mtimeMs; } catch { return 0; } };

/** When HEAD last moved. The entry's own time: git's garbage collection rewrites every worktree's log file, so its date says nothing. */
function lastReflogEntry(file: string): number {
  try { return Number(/> (\d+) [+-]\d{4}(?:\t.*)?$/.exec(fs.readFileSync(file, "utf-8").trimEnd().split("\n").pop()!)?.[1] ?? 0) * 1000; } catch { return 0; }
}

/**
 * When a tree was last used, from what use leaves behind: its git directory, its workspace record, and the transcripts
 * of the sessions that ran in it or acquired it. The live roster says who is there now, never who was there yesterday.
 */
export function lastSignOfUse(tree: string, state: PersistedWorkspaceState | null): number {
  const gitDir = treeGitDir(tree);
  const times = [mtime(tree), Date.parse(state?.updatedAt ?? "") || 0];
  if (gitDir) {
    for (const f of ["HEAD", "index", "ORIG_HEAD", "COMMIT_EDITMSG"]) times.push(mtime(path.join(gitDir, f)));
    times.push(lastReflogEntry(path.join(gitDir, "logs", "HEAD")));
  }
  // Claude Code names a project folder for its cwd, every other character a dash.
  const projects = path.join(homeDir(), ".claude", "projects");
  const slug = tree.replace(/[^A-Za-z0-9]/g, "-");
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(projects); } catch { /* no Claude here */ }
  for (const d of dirs) {
    if (d === slug || d.startsWith(`${slug}-`)) {
      try { for (const f of fs.readdirSync(path.join(projects, d))) if (f.endsWith(".jsonl")) times.push(mtime(path.join(projects, d, f))); } catch { /* gone meanwhile */ }
    }
    for (const s of state?.sessions ?? []) times.push(mtime(path.join(projects, d, `${s}.jsonl`)));
  }
  return Math.max(...times);
}

/** A folder standing in one of the places a tree keeps other checkouts, their trash included, or null. */
export function nestedTree(tree: string): string | null {
  for (const root of NESTED_TREE_ROOTS) {
    try {
      const inner = fs.readdirSync(path.join(tree, root), { withFileTypes: true }).find((e) => e.isDirectory() && (e.name.startsWith(TRASH_PREFIX) || fs.existsSync(path.join(tree, root, e.name, ".git"))));
      if (inner) return `${root}/${inner.name}`;
    } catch { /* none kept here */ }
  }
  return null;
}

const HALF_DONE = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"];
const ago = (ms: number) => ms < 2 * DAY_MS ? `${Math.floor(ms / 3_600_000)} h` : `${Math.floor(ms / DAY_MS)} days`;

/**
 * Everything `tree` holds that git does not have yet, read without writing a byte anywhere; or why the tree must stay.
 * Cheap reasons come first, so a tree in use costs no read of its files. `estimate` takes the tracked files git's stat
 * cache calls unchanged at its word, and leaves out the worktrees inside it, which go first: enough for a dry run, never for a record.
 * `beforeRead` is called once the cheap reasons are asked, before the first file is read; it may refuse too.
 */
type SurveyOptions = { idleMs: number; now?: number; estimate?: boolean; beforeRead?: () => Promise<void> };
export async function surveyTree(repoRoot: string, name: string, tree: string, o: SurveyOptions): Promise<Survey | { stays: string; needs?: number }> {
  try {
    return await survey(repoRoot, name, tree, o);
  } catch (err) {
    if (err instanceof NoRoom) return { stays: err.message, needs: err.needs };
    return { stays: err instanceof Unrecordable ? err.message : `it could not be read whole: ${(err as Error).message.split("\n")[0].slice(0, 200)}` };
  }
}

async function survey(repoRoot: string, name: string, tree: string, { idleMs, now = Date.now(), estimate = false, beforeRead }: SurveyOptions): Promise<Survey> {
  const held = heldReason(tree);
  if (held) stay(held);
  const landHold = readHold(tree);
  if (landHold) stay(`held by cast land hold: ${landHold.reason}`);
  const lock = treeLock(tree);
  if (lock !== null && lockHolds(lock)) stay(`locked${lock ? `: ${lock}` : ""}`);
  const inner = estimate ? null : nestedTree(tree);
  if (inner) stay(`${inner} is a worktree inside it, which has to go first`);
  const state = readState(repoRoot, name);
  const fresh = (at: number) => { if (now - at < idleMs) stay(`used ${ago(Math.max(0, now - at))} ago, and only a tree unused for ${ago(idleMs)} is archived`); return at; };
  let lastUsed = fresh(lastSignOfUse(tree, state));

  const gitDir = treeGitDir(tree) ?? stay("it has no working .git link");
  const real = async (cwd: string, what: string) => fs.realpathSync(await git(cwd, ["rev-parse", "--path-format=absolute", what]));
  if (await real(tree, "--show-toplevel") !== fs.realpathSync(tree)) stay("git does not see it as a checkout of its own");
  const common = await real(tree, "--git-common-dir");
  if (common !== await real(repoRoot, "--git-common-dir")) stay("it belongs to another repository");
  if (path.dirname(gitDir) !== path.join(common, "worktrees")) stay("it is not a linked worktree");
  const half = HALF_DONE.find((f) => fs.existsSync(path.join(gitDir, f)));
  if (half) stay(`${half} stands: an operation is half done`);
  if (fs.existsSync(path.join(gitDir, "index.lock"))) stay("a git command holds its index");
  if (fs.existsSync(path.join(gitDir, "config.worktree"))) stay("it has git settings of its own");
  if (await git(tree, ["for-each-ref", "refs/worktree", "refs/bisect", "refs/rewritten"])) stay("it has refs of its own");
  const pushes = (await gitTry(repoRoot, ["config", "--get-regexp", "^remote\\..*\\.(mirror|push)$"]) ?? "").split("\n").filter(Boolean);
  if (pushes.some((l) => /\.mirror (?!false|no|off|0$)/.test(l) || /\.push \+?refs\/(?:\*|codecast)/.test(l))) stay("a remote of this repository pushes every ref, so a record could leave this machine");

  const gitState = gitStateOf(gitDir);
  const format = await git(tree, ["rev-parse", "--show-object-format"]);
  const head = await gitTry(tree, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) ?? stay("it has no commit");
  const branch = await gitTry(tree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const headFiles = await lsTree(tree, "HEAD");
  const staged = new Map<string, Entry>();
  for (const l of await names(tree, ["ls-files", "-s", "-z"])) {
    const m = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(l)!;
    if (m[3] !== "0") stay("its index holds an unresolved merge");
    staged.set(m[4], { path: m[4], mode: m[1], oid: m[2] });
  }
  if ((await names(tree, ["ls-files", "-v", "-z"])).some((l) => /^[a-zS]/.test(l))) stay("git was told to overlook some of its files (skip-worktree or assume-unchanged)");

  await beforeRead?.();
  const ignored = new Set((await names(tree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])).map((p) => p.replace(/\/$/, "")));
  const isIgnored = (rel: string) => { for (let at = rel; at !== "."; at = path.posix.dirname(at)) if (ignored.has(at)) return true; return false; };
  const skipped: string[] = [];
  let known: Map<string, Entry> | undefined;
  if (estimate) {
    known = new Map(staged);
    for (const p of await names(tree, ["diff-files", "--name-only", "-z"])) known.delete(p);
  }
  const { files, emptyDirs } = await readDisk(tree, format, (rel, isDir) => {
    if (estimate && NESTED_TREE_ROOTS.includes(rel)) return true;
    const base = path.posix.basename(rel);
    const again = isDir ? REBUILDABLE.has(base) || fs.existsSync(path.join(tree, rel, "pyvenv.cfg")) : base.endsWith(".tsbuildinfo");
    if (!again || !isIgnored(rel)) return false;
    skipped.push(rel);
    return true;
  }, known);
  for (const p of headFiles.keys()) if (skipped.some((d) => p === d || p.startsWith(`${d}/`))) stay(`${p} is committed inside a folder of installs or build output`);

  // A submodule never checked out is an empty folder; one checked out was refused above as a repository of its own.
  const deleted = [...headFiles.values()].filter((e) => e.mode !== "160000" && !files.has(e.path)).map((e) => e.path);
  const toGit: string[] = [];
  const toStore: string[] = [];
  let bytes = 0;
  for (const [rel, f] of files) {
    const was = headFiles.get(rel);
    if (was?.oid === f.oid && was.mode === f.mode) continue;
    bytes += f.bytes;
    const untracked = !was && !staged.has(rel);
    const outside = (untracked && isIgnored(rel)) || (f.mode !== "120000" && (f.bytes > MAX_SCAN_BYTES || keptOutOfGit(rel, await fsp.readFile(path.join(tree, rel)))));
    (outside ? toStore : toGit).push(rel);
    lastUsed = Math.max(lastUsed, mtime(path.join(tree, rel)));
  }
  fresh(lastUsed);
  if (bytes > MAX_RECORD_BYTES) stay(`it holds ${(bytes / 1024 ** 3).toFixed(1)} GB of its own files, more than is copied without a person`);

  // The index becomes a commit, so what is staged must be fit for one.
  const stagedNew = [...staged.values()].filter((e) => e.mode !== "160000" && headFiles.get(e.path)?.oid !== e.oid);
  const pathsOf = new Map<string, string[]>();
  for (const e of stagedNew) pathsOf.set(e.oid, [...(pathsOf.get(e.oid) ?? []), e.path]);
  await eachBlob(tree, [...pathsOf.keys()], (oid, body) => {
    for (const rel of pathsOf.get(oid)!) if (body.length > MAX_SCAN_BYTES || keptOutOfGit(rel, body)) stay(`${rel} is staged and looks like a secret, or is too large to tell`);
  });

  const lost = await reflogOnly(tree, gitDir, head, state?.startPoint);
  await refuseSecretCommits(tree, [head, ...lost]);

  if (await freeBytes() < bytes + DISK_FLOOR_BYTES) throw new NoRoom("the disk has no room to copy what it holds", bytes + DISK_FLOOR_BYTES);
  return { head, branch, format, files, headFiles, toGit, toStore, deleted, emptyDirs, skipped, lost, gitState, bytes, lastUsed };
}

const freeBytes = async () => { const { bavail, bsize } = await fsp.statfs(codecastDirOnDisk()); return bavail * bsize; };
const codecastDirOnDisk = () => fs.existsSync(codecastPath()) ? codecastPath() : homeDir();

/**
 * Commits the tree's own reflog names that nothing else would keep: amended, reset or rebased away. The snapshot a
 * seeded tree was cut from is left out: it is the laptop's, it carries the laptop's .env files, and a release drops it.
 */
async function reflogOnly(tree: string, gitDir: string, head: string, startPoint?: string): Promise<string[]> {
  const oids = new Set<string>();
  for (const f of ["logs/HEAD", "ORIG_HEAD"]) {
    let text = "";
    try { text = fs.readFileSync(path.join(gitDir, f), "utf-8"); } catch { continue; }
    for (const l of text.split("\n")) for (const w of l.split(" ").slice(0, 2)) if (/^[0-9a-f]{40,64}$/.test(w) && !/^0+$/.test(w)) oids.add(w);
  }
  if (startPoint) oids.delete(await gitTry(tree, ["rev-parse", "--verify", "--quiet", `${startPoint}^{commit}`]) ?? "");
  oids.delete(head);
  if (!oids.size) return [];
  const present = (await git(tree, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: `${[...oids].join("\n")}\n` })).split("\n").filter((l) => l.endsWith(" commit")).map((l) => l.split(" ")[0]);
  if (!present.length) return [];
  const beyond = new Set((await git(tree, ["rev-list", "--stdin"], { input: `${present.join("\n")}\n^${head}\n--not\n--remotes\n` })).split("\n"));
  return present.filter((o) => beyond.has(o));
}

/** Keep the tree when a commit no remote has holds a secret: the ref would hold on to it. */
async function refuseSecretCommits(tree: string, tips: string[]): Promise<void> {
  const listed = (await gitBuffer(tree, ["rev-list", "--objects", "--stdin"], { input: `${tips.join("\n")}\n--not\n--remotes\n` })).toString("utf-8").split("\n");
  const at = new Map(listed.map((l) => /^([0-9a-f]+) (.+)$/.exec(l)).filter((m) => !!m).map((m) => [m[1], m[2]] as const));
  if (!at.size) return;
  const blobs = (await git(tree, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: `${[...at.keys()].join("\n")}\n` })).split("\n").map((l) => l.split(" ")).filter(([, type]) => type === "blob");
  const big = blobs.find(([, , size]) => Number(size) > MAX_SCAN_BYTES);
  if (big) stay(`a commit of its own adds ${at.get(big[0])}, too large to check for secrets`);
  await eachBlob(tree, blobs.map(([oid]) => oid), (oid, body) => { if (committedSecret(at.get(oid)!, body)) stay(`a commit of its own holds ${at.get(oid)}, which looks like a secret`); });
}

// ---------------------------------------------------------------------------
// the record
// ---------------------------------------------------------------------------

type Kept = { ref: string; manifest: Manifest };

const IDENT = Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((w) => [[`GIT_${w}_NAME`, "codecast"], [`GIT_${w}_EMAIL`, "codecast@localhost"]]));
const storedFile = (id: string, rel: string) => path.join(keptStore(id), "files", rel);
const manifestFile = (id: string) => path.join(keptStore(id), "manifest.json");
const sha256 = (body: Buffer | string) => createHash("sha256").update(body).digest("hex");

async function writeSynced(file: string, body: Buffer | string): Promise<void> {
  const h = await fsp.open(file, "wx", 0o600);
  try { await h.writeFile(body); await h.sync(); } finally { await h.close(); }
}

/** Copy a file into the store under 700 folders, as 600, on disk before this returns. */
async function storeCopy(from: string, to: string): Promise<void> {
  await fsp.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
  const out = await fsp.open(to, "wx", 0o600);
  try {
    for await (const chunk of fs.createReadStream(from)) await out.writeFile(chunk as Buffer);
    await out.sync();
  } finally { await out.close(); }
}

/** Write the record of a surveyed tree. On any failure nothing of it stays. */
async function writeRecord(repoRoot: string, name: string, tree: string, s: Survey, reason: string, now: Date): Promise<Kept> {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const safe = name.replace(/[^A-Za-z0-9_-]+/g, "-");
  const id = `${stamp}-${safe}-${sha256(tree).slice(0, 8)}`;
  const ref = `${KEPT_REF_PREFIX}${safe}/${stamp}`;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "cast-keep-"));
  try {
    await fsp.mkdir(keptStore(), { recursive: true, mode: 0o700 });
    await fsp.mkdir(keptStore(id), { mode: 0o700 });
    const store: StoredFile[] = [];
    for (const rel of s.toStore) {
      const f = s.files.get(rel)!;
      if (f.mode === "120000") store.push({ ...f, path: rel, link: await fsp.readlink(path.join(tree, rel)) });
      else { await storeCopy(path.join(tree, rel), storedFile(id, rel)); store.push({ ...f, path: rel }); }
    }
    const manifest: Manifest = {
      v: 1, id, name, repoRoot, path: tree, branch: s.branch, head: s.head, format: s.format, reason, at: now.toISOString(), host: os.hostname(),
      store, perms: Object.fromEntries(s.toGit.filter((p) => s.files.get(p)!.mode !== "120000").map((p) => [p, s.files.get(p)!.perm])),
      emptyDirs: s.emptyDirs, skipped: s.skipped, workspace: readState(repoRoot, name),
    };
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    await writeSynced(manifestFile(id), text);

    // Raw bytes, no filters: git must give back exactly what is on disk.
    const plain = s.toGit.filter((p) => s.files.get(p)!.mode !== "120000");
    const made = plain.length ? (await git(tree, ["hash-object", "-w", "--no-filters", "--stdin-paths"], { input: `${plain.join("\n")}\n` })).split("\n") : [];
    plain.forEach((p, i) => { if (made[i] !== s.files.get(p)!.oid) stay(`${p} changed while it was recorded`); });
    for (const p of s.toGit) if (!plain.includes(p)) await git(tree, ["hash-object", "-w", "--stdin"], { input: await fsp.readlink(path.join(tree, p), { encoding: "buffer" }) });
    const env = { GIT_INDEX_FILE: path.join(tmp, "work") };
    await git(tree, ["read-tree", "HEAD"], { env });
    const zero = "0".repeat(s.head.length);
    const lines = [...s.deleted.map((p) => `0 ${zero}\t${p}\0`), ...s.toGit.map((p) => `${s.files.get(p)!.mode} ${s.files.get(p)!.oid}\t${p}\0`)];
    // Deletions first: a file may stand where a folder was.
    await git(tree, ["update-index", "-z", "--index-info"], { env, input: lines.join("") });
    const workTree = await git(tree, ["write-tree"], { env });

    const own = await git(tree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    await fsp.copyFile(own, path.join(tmp, "staged"));
    const stagedTree = await git(tree, ["write-tree"], { env: { GIT_INDEX_FILE: path.join(tmp, "staged") } });
    const stagedCommit = await git(repoRoot, ["commit-tree", stagedTree, "-p", s.head, "-m", `index of kept worktree ${name}`], { env: IDENT });
    const message = [`kept worktree ${name}`, "", `codecast-kept: ${id}`, `codecast-branch: ${s.branch ?? "(detached)"}`, `codecast-manifest: ${sha256(text)}`].join("\n");
    const commit = await git(repoRoot, ["commit-tree", workTree, ...[s.head, stagedCommit, ...s.lost].flatMap((p) => ["-p", p]), "-m", message], { env: IDENT });
    // The empty old value: never over an earlier record.
    await git(repoRoot, ["update-ref", ref, commit, ""]);
    return { ref, manifest };
  } catch (err) {
    await dropRecordOf(repoRoot, ref, id);
    throw err;
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

async function dropRecordOf(repoRoot: string, ref: string, id: string): Promise<void> {
  await gitTry(repoRoot, ["update-ref", "-d", ref]);
  await fsp.rm(keptStore(id), { recursive: true, force: true });
}

/** What a record says the tree held, read back from the ref and the store, every kept file's bytes hashed again. */
async function readRecord(repoRoot: string, { ref, manifest }: Kept): Promise<{ files: Map<string, { mode: string; oid: string }>; staged: string }> {
  const files = new Map([...(await lsTree(repoRoot, ref))].filter(([, e]) => e.mode !== "160000").map(([p, e]) => [p, { mode: e.mode, oid: e.oid }]));
  const fromGit = [...files.values()].map((f) => f.oid);
  if (fromGit.length) {
    const answers = (await git(repoRoot, ["cat-file", "--batch-check=%(objecttype)"], { input: `${fromGit.join("\n")}\n` })).split("\n");
    if (answers.length !== fromGit.length || answers.some((t) => t !== "blob")) throw new Error("the record names file content git does not have");
  }
  const parents = (await git(repoRoot, ["rev-parse", `${ref}^@`])).split("\n");
  if (parents[0] !== manifest.head) throw new Error("the record does not stand on the tree's commit");
  // Walks every commit, folder and file no remote has; a missing one fails it.
  await git(repoRoot, ["rev-list", "--objects", "--quiet", ref, "--not", "--remotes"]);
  const added = (await names(repoRoot, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", manifest.head, ref])).filter((p) => files.has(p)).map((p) => files.get(p)!.oid);
  await eachBlob(repoRoot, added, (oid, body) => { if (blobOid(manifest.format, body) !== oid) throw new Error("a recorded file reads back differently from git"); });
  for (const f of manifest.store) {
    if (f.link === undefined) {
      const at = storedFile(manifest.id, f.path);
      const st = await fsp.lstat(at);
      if (!st.isFile() || (st.mode & 0o777) !== 0o600) throw new Error(`the kept copy of ${f.path} is not a private file`);
      if (await hashFile(at, st.size, manifest.format) !== f.oid) throw new Error(`the kept copy of ${f.path} reads back differently`);
    } else if (blobOid(manifest.format, Buffer.from(f.link)) !== f.oid) throw new Error(`the link ${f.path} was not kept exactly`);
    files.set(f.path, { mode: f.mode, oid: f.oid });
  }
  return { files, staged: parents[1] };
}

type Recorded = Map<string, { mode: string; oid: string }>;

/**
 * The first way the tree at `at` differs from its record, or null. `gone`: files the release itself takes out (shared
 * links, what a teardown command removes) may be missing. `added`: which files the record lacks are no difference.
 */
async function difference(at: string, kept: Pick<Kept, "manifest">, recorded: Recorded, { gone = false, added = () => false }: { gone?: boolean; added?: (rel: string) => boolean } = {}): Promise<string | null> {
  const skipped = new Set(kept.manifest.skipped);
  const { files } = await readDisk(at, kept.manifest.format, (rel) => skipped.has(rel));
  for (const [p, f] of files) {
    const r = recorded.get(p);
    if (!r && added(p)) continue;
    if (!r) return `${p} is not in the record`;
    if (r.oid !== f.oid || r.mode !== f.mode) return `${p} differs from the record`;
  }
  const missing = gone ? undefined : [...recorded.keys()].find((p) => !files.has(p));
  return missing ? `${missing} is recorded but gone` : null;
}

/** Write the recorded files `paths` into the tree at `target`, over whatever stands there, with their permissions. */
async function writeFiles(repoRoot: string, target: string, m: Manifest, recorded: Recorded, paths: ReadonlySet<string>): Promise<void> {
  const place = async (rel: string) => {
    const at = path.join(target, rel);
    if (!at.startsWith(`${target}/`)) throw new Error(`the record names a path outside the tree: ${rel}`);
    await fsp.rm(at, { recursive: true, force: true });
    await fsp.mkdir(path.dirname(at), { recursive: true });
    return at;
  };
  const stored = new Set(m.store.map((f) => f.path));
  const byOid = new Map<string, Array<[string, string]>>();
  for (const [p, r] of recorded) if (paths.has(p) && !stored.has(p)) byOid.set(r.oid, [...(byOid.get(r.oid) ?? []), [p, r.mode]]);
  await eachBlob(repoRoot, [...byOid.keys()], async (oid, body) => {
    for (const [p, mode] of byOid.get(oid)!) {
      const at = await place(p);
      if (mode === "120000") { await fsp.symlink(Buffer.from(body), at); continue; }
      await fsp.writeFile(at, body, { flag: "wx" });
      await fsp.chmod(at, m.perms[p] ?? (mode === "100755" ? 0o755 : 0o644));
    }
  });
  for (const f of m.store) {
    if (!paths.has(f.path)) continue;
    const at = await place(f.path);
    if (f.link !== undefined) { await fsp.symlink(f.link, at); continue; }
    await storeCopy(storedFile(m.id, f.path), at);
    await fsp.chmod(at, f.perm);
  }
}

/** Whether nothing stands at `rel` in the tree, and every folder above it is a folder or missing: never a link, which may lead out. */
function isFree(tree: string, rel: string): boolean {
  const parts = rel.split("/");
  for (let n = 1; n <= parts.length; n++) {
    let st: fs.Stats;
    try { st = fs.lstatSync(path.join(tree, ...parts.slice(0, n))); } catch (err) { return (err as NodeJS.ErrnoException).code === "ENOENT"; }
    if (n === parts.length || !st.isDirectory()) return false;
  }
  return false;
}

/**
 * After a release that failed: put back what it took out of the tree (its teardown commands ran there), and answer the
 * first recorded file that still is not what was recorded, or null when all of them stand. What stands there now is never written over.
 */
async function putBack(repoRoot: string, tree: string, kept: Kept, recorded: Recorded): Promise<string | null> {
  const m = kept.manifest;
  const skipped = new Set(m.skipped);
  const { files } = await readDisk(tree, m.format, (rel) => skipped.has(rel));
  await writeFiles(repoRoot, tree, m, recorded, new Set([...recorded.keys()].filter((p) => !files.has(p) && isFree(tree, p))));
  for (const d of m.emptyDirs) if (isFree(tree, d)) await fsp.mkdir(path.join(tree, d), { recursive: true });
  return difference(tree, kept, recorded, { added: () => true });
}

// ---------------------------------------------------------------------------
// archive
// ---------------------------------------------------------------------------

/** The log runSetup writes into the tree, of the teardown commands too (workspace/setup.ts). */
const SETUP_LOG_RE = /^\.codecast\/logs\/setup-[^/]+\.log$/;

/**
 * A tree refused for what a whole read of it found is read again only when it was used, the days asked for changed, the
 * room it `needs` is there, or a day passed: a short disk is swept every 30 minutes. Reasons that cost no read are asked anew each time.
 */
const refused = new Map<string, { used: number; idleMs: number; at: number; reason: string; needs?: number }>();

/**
 * How a release that failed is undone. The tree's git directory leaves the repository with it, or `git worktree prune`
 * would delete it: moved whole, not a byte of it written, so nothing but a rename stands between the tree and git. The
 * release also drops a seeded tree's snapshot ref, and its branch when nothing was committed there.
 */
async function undoable(repoRoot: string, tree: string, gitDir: string, s: Survey, state: PersistedWorkspaceState | null) {
  const aside = (trash: string) => path.join(trash, `.codecast-git-${path.basename(gitDir)}`);
  const refs = (await Promise.all([s.branch && `refs/heads/${s.branch}`, state?.startPoint?.startsWith("refs/") && state.startPoint]
    .map(async (ref) => ref ? [ref, await gitTry(repoRoot, ["rev-parse", "--verify", "--quiet", ref])] as const : null))).filter((r) => !!r?.[1]);
  return {
    take: (trash: string) => moveDir(gitDir, aside(trash)),
    giveBack: (trash: string) => {
      if (fs.existsSync(gitDir) || !fs.existsSync(aside(trash))) return;
      fs.mkdirSync(path.dirname(gitDir), { recursive: true }); // git removes it with the last worktree
      moveDir(aside(trash), gitDir);
    },
    /** Put the refs back, then ask git whether the tree is what was surveyed: only then may its record go. */
    whole: async (): Promise<boolean> => {
      for (const r of refs) await gitTry(repoRoot, ["update-ref", r![0], r![1]!, ""]); // only where it is gone
      return treeGitDir(tree) === gitDir && gitStateOf(gitDir) === s.gitState && await gitTry(tree, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) === s.head;
    },
  };
}

/**
 * Record `tree`, check the record, and remove it. `usedNow` is asked last. The branch stays. On any doubt or failure the
 * tree is as it was and no record of it remains; when the tree cannot be shown to be back whole, in git and file by file,
 * the record stays too.
 */
export async function archiveWorktree(o: { repoRoot: string; name: string; tree: string; reason: string; idleMs: number; usedNow: () => Promise<string | null>; log: (m: string) => void }): Promise<GcVerdict> {
  const { repoRoot, name, tree, log } = o;
  const keep = (why: string): GcVerdict => {
    log(`[WORKTREE-ARCHIVE] kept ${name}: ${why}`);
    return { action: "kept", name, path: tree, reason: `${o.reason}; not archived: ${why}` };
  };
  // Never remembered: the next sweep may find it gone.
  const inner = nestedTree(tree);
  if (inner) return keep(`${inner} is a worktree inside it, which has to go first`);
  const state = readState(repoRoot, name);
  const used = lastSignOfUse(tree, state);
  const refuse = (reason: string, needs?: number) => { refused.set(tree, { used, idleMs: o.idleMs, at: Date.now(), reason, needs }); return keep(reason); };

  let read = false;
  const s = await surveyTree(repoRoot, name, tree, {
    idleMs: o.idleMs,
    beforeRead: async () => {
      const b = refused.get(tree);
      if (b && b.used === used && b.idleMs === o.idleMs && Date.now() - b.at < DAY_MS && (b.needs === undefined || await freeBytes() < b.needs)) stay(b.reason);
      read = true;
    },
  });
  if ("stays" in s) return read ? refuse(s.stays, s.needs) : keep(s.stays);
  let kept: Kept | null = null;
  const gitDir = treeGitDir(tree)!;
  const back = await undoable(repoRoot, tree, gitDir, s, state);
  let recorded: Recorded | null = null;
  let begun = false;
  let removed = false;
  const links = sharedLinks(state);
  const tearsDown = !!state?.manifest.teardown?.run?.length;
  try {
    kept = await writeRecord(repoRoot, name, tree, s, o.reason, new Date());
    const held = recorded = (await readRecord(repoRoot, kept)).files;
    const off = await difference(tree, kept, held);
    if (off || gitStateOf(gitDir) !== s.gitState) stay(`it changed while it was recorded (${off ?? "git moved in it"})`);
    // Open files too: a writer that sits elsewhere never shows as a working directory.
    const working = async (at: string) => {
      const procs = await readTreeProcesses([at]);
      if (!procs) stay("which processes work in it could not be read");
      if (procs!.length) stay(`a process works in it: ${procs!.slice(0, 3).map((p) => `pid ${p.pid} (${p.command})`).join(", ")}`);
    };
    await working(tree);
    const using = await o.usedNow();
    if (using) stay(using);
    const ref = kept;
    begun = true;
    await releaseTree(repoRoot, tree, {
      prepare: async (trash) => {
        const late = await difference(trash, ref, held, { gone: true, added: (rel) => tearsDown && SETUP_LOG_RE.test(rel) });
        if (late || gitStateOf(gitDir) !== s.gitState) stay(`it changed while it was being removed (${late ?? "git moved in it"})`);
        await working(trash);
        back.take(trash);
      },
      undo: back.giveBack,
    });
    removed = true;
    await gitTry(repoRoot, ["update-ref", "-d", `${MERGED_REF_PREFIX}${name}`]);
    refused.delete(tree);
    log(`[WORKTREE-ARCHIVE] archived ${name} (${tree}): ${s.toGit.length + s.deleted.length} change(s) and ${s.lost.length} loose commit(s) at ${kept.ref}, ${s.toStore.length} file(s) in ${keptStore(kept.manifest.id)}; cast ws unarchive ${name} brings it back`);
    return { action: "released", name, path: tree };
  } catch (err) {
    const why = (err as Error).message.split("\n")[0].slice(0, 300);
    // The record goes only once the tree stands and git has it whole. Until then the record may be all there is.
    if (!removed && kept) {
      const stands = fs.existsSync(tree);
      if (stands) for (const l of links) try { if (!fs.existsSync(l.at)) fs.symlinkSync(l.target, l.at); } catch { /* the next acquire links it */ }
      try { if (stands && state) writeState(repoRoot, { ...state, updatedAt: new Date().toISOString() }); } catch (e) { log(`[WORKTREE-ARCHIVE] ${name}: its workspace record could not be written back: ${(e as Error).message}`); }
      // Before the release began nothing of the tree was touched.
      const lacks = !begun ? null : !stands || !await back.whole() ? "git does not have it as it was" : await putBack(repoRoot, tree, kept, recorded!).catch((e) => (e as Error).message.split("\n")[0].slice(0, 200));
      if (lacks) return keep(`${why}; it could not be put back whole (${lacks}), so its record stays: cast ws unarchive ${name} --to <folder> (${kept.ref})`);
      try { await dropRecordOf(repoRoot, kept.ref, kept.manifest.id); } catch (e) { log(`[WORKTREE-ARCHIVE] ${name}: its unused record could not be removed: ${(e as Error).message}`); }
    }
    return err instanceof Unrecordable ? keep(why) : refuse(why);
  }
}

/** The shared directory links (workspace.toml `share`) a release takes out before the rename, to put back if it fails. */
function sharedLinks(state: PersistedWorkspaceState | null): Array<{ at: string; target: string }> {
  return (state?.manifest.setup.share ?? []).flatMap((rel) => {
    const at = path.join(state!.path, rel);
    try { return [{ at, target: fs.readlinkSync(at) }]; } catch { return []; }
  });
}

// ---------------------------------------------------------------------------
// list and restore
// ---------------------------------------------------------------------------

export type KeptTree = Kept & { commit: string; missing?: string };

/** The records of a repository, newest first. One whose store is gone or altered says so. */
export async function listKept(repoRoot: string): Promise<KeptTree[]> {
  const out: KeptTree[] = [];
  for (const line of (await git(repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)", KEPT_REF_PREFIX])).split("\n").filter(Boolean)) {
    const [ref, commit] = line.split(" ");
    const body = await git(repoRoot, ["log", "-1", "--format=%B", commit]);
    const field = (k: string) => new RegExp(`^codecast-${k}: (.+)$`, "m").exec(body)?.[1] ?? "";
    const id = field("kept");
    try {
      const text = await fsp.readFile(manifestFile(id), "utf-8");
      if (sha256(text) !== field("manifest")) throw new Error("its manifest was altered");
      out.push({ ref, commit, manifest: JSON.parse(text) as Manifest });
    } catch (err) {
      out.push({ ref, commit, manifest: { id, name: ref.slice(KEPT_REF_PREFIX.length).split("/")[0], at: "" } as Manifest, missing: (err as Error).message });
    }
  }
  return out.sort((a, b) => b.manifest.id.localeCompare(a.manifest.id));
}

/**
 * Bring an archived tree back where it stood, or at `to`: its commit and branch, what was staged, every working file
 * with its permissions, then a full check against the record. The record stays. `which` is a name (its newest record) or an id.
 */
export async function restoreArchived(repoRoot: string, which: string, to?: string): Promise<{ path: string; notes: string[] }> {
  const found = (await listKept(repoRoot)).find((k) => k.manifest.id === which || k.manifest.name === which || k.ref === which);
  if (!found) throw new Error(`no archived worktree "${which}" in ${repoRoot}; cast ws archived lists them`);
  if (found.missing) throw new Error(`${which}: the files kept outside git cannot be read (${found.missing}); the rest is at ${found.ref}`);
  const { manifest: m, ref } = found;
  const recorded = await readRecord(repoRoot, found);
  const notes: string[] = [];
  // A tree that stood inside another goes under the main checkout once that one is gone.
  const parent = m.path.lastIndexOf(`/${WORKTREES_DIR}/`);
  const orphan = !to && parent > 0 && !fs.existsSync(path.join(m.path.slice(0, parent), ".git"));
  if (orphan) notes.push(`the worktree it stood in is gone (${m.path.slice(0, parent)}), so it is under this checkout`);
  const target = path.resolve(to ?? (orphan ? path.join(repoRoot, WORKTREES_DIR, m.name) : m.path));
  if (fs.existsSync(target)) throw new Error(`${target} exists already; pass --to for another place`);
  const held = heldReason(target);
  if (held) throw new Error(`${target}: ${held}`);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const noHooks = ["-c", "core.hooksPath=/dev/null"];
  await withWorktreeAdd(repoRoot, () => git(repoRoot, [...noHooks, "worktree", "add", "--quiet", "--detach", target, m.head]));

  // The checkout is most of it; what git's filters or the leftovers made different is written over it, byte for byte.
  const { files } = await readDisk(target, m.format, () => false);
  for (const p of files.keys()) if (!recorded.files.has(p)) await fsp.rm(path.join(target, p), { recursive: true, force: true });
  const stored = new Set(m.store.map((f) => f.path));
  await writeFiles(repoRoot, target, m, recorded.files, new Set([...recorded.files].filter(([p, r]) => stored.has(p) || files.get(p)?.oid !== r.oid || files.get(p)?.mode !== r.mode).map(([p]) => p)));
  for (const d of m.emptyDirs) await fsp.mkdir(path.join(target, d), { recursive: true });
  await git(target, ["read-tree", recorded.staged]);
  await git(target, ["update-index", "-q", "--refresh"]).catch(() => "");

  if (m.branch) {
    const tip = await gitTry(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${m.branch}`]);
    const taken = (await git(repoRoot, ["worktree", "list", "--porcelain"])).split("\n").includes(`branch refs/heads/${m.branch}`);
    if (taken || (tip && tip !== m.head)) notes.push(`it is on no branch: ${m.branch} ${taken ? "is checked out elsewhere" : "has moved since"}`);
    else {
      if (!tip) await git(repoRoot, ["branch", "--no-track", m.branch, m.head]);
      await git(target, ["symbolic-ref", "HEAD", `refs/heads/${m.branch}`]);
    }
  }
  const off = await difference(target, found, recorded.files);
  if (off) throw new Error(`${target} is back but does not match its record: ${off}. The record stays at ${ref}`);
  if (m.skipped.length) notes.push(`installs and caches were not kept (${m.skipped.slice(0, 4).join(", ")}${m.skipped.length > 4 ? ` and ${m.skipped.length - 4} more` : ""}): cast ws acquire ${m.name} installs them again`);
  return { path: target, notes };
}
