/**
 * Reading a worktree for its archive (worktreeArchive.ts): git's plumbing on raw bytes, what counts as a secret, when a
 * tree was last used, and the survey, which says what the tree holds that git lacks, or why it must stay.
 * Nothing here writes.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { SECRET_SHAPES } from "@codecast/shared/contracts/secretShapes";
import { SYNC_REBUILT_DIRS } from "./cloud/syncSide.js";
import { codecastPath, homeDir } from "./codecastDir.js";
import { readHold, treeGitDir } from "./land/hold.js";
import { mapLimit } from "./land/scan.js";
import { spawn } from "./proc.js";
import { isCredentialFilePath, liveVendorToken, PRIVATE_KEY_RE } from "./secretPatterns.js";
import { readState, type PersistedWorkspaceState } from "./workspace/contract.js";
import { NESTED_TREE_ROOTS } from "./workspace/destroyGuard.js";
import { heldReason } from "./workspace/treePolicy.js";
import { TRASH_PREFIX } from "./workspace/trash.js";
import { lockHolds, treeLock } from "./worktreeGc.js";

/** More leftovers than this and a person decides: copying them would cost the room the removal is for. */
export const MAX_RECORD_BYTES = 1024 * 1024 * 1024;
/** Room that must be left on the disk once the leftovers are copied. */
const DISK_FLOOR_BYTES = 1024 * 1024 * 1024;
/** Above this an uncommitted file goes to the store unread for secrets, and a commit that adds one keeps the tree. */
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
export const DAY_MS = 86_400_000;

/** Folder names an install or a build makes again. The three left out of the sync's list also hold state no build remakes (a local database, pulled env files). */
const REBUILDABLE = new Set(SYNC_REBUILT_DIRS.filter((d) => ![".vercel", ".wrangler", ".terraform"].includes(d)));

export class Unrecordable extends Error {}
class NoRoom extends Unrecordable { constructor(why: string, readonly needs: number) { super(why); } }
export const stay = (why: string): never => { throw new Unrecordable(why); };

export type FileState = { mode: "100644" | "100755" | "120000"; oid: string; bytes: number; perm: number };
type Entry = { path: string; mode: string; oid: string };
export type StoredFile = FileState & { path: string; link?: string };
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
export const git = async (cwd: string, args: string[], o: Parameters<typeof gitBuffer>[2] = {}) => (await gitBuffer(cwd, args, o)).toString("utf-8").trim();
export const gitTry = (cwd: string, args: string[]) => git(cwd, args).catch(() => null);

/** NUL-separated names. One that is not UTF-8, or holds a newline, would come back as another name. */
export async function names(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string[]> {
  const list = (await gitBuffer(cwd, args, { env })).toString("utf-8").split("\0").filter(Boolean);
  for (const n of list) checkName(n);
  return list;
}
function checkName(name: string): void {
  if (/[\n\r\uFFFD]/.test(name)) stay(`a file name cannot be recorded exactly: ${JSON.stringify(name).slice(0, 120)}`);
}

export async function lsTree(cwd: string, ref: string): Promise<Map<string, Entry>> {
  return new Map((await names(cwd, ["ls-tree", "-r", "-z", "--full-tree", ref])).map((l) => {
    const m = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(l)!;
    return [m[3], { path: m[3], mode: m[1], oid: m[2] }] as const;
  }));
}

/** Read blobs one after another, so a large set is never in memory at once. */
export async function eachBlob(cwd: string, oids: readonly string[], fn: (oid: string, body: Buffer) => void | Promise<void>): Promise<void> {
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

export const blobOid = (format: string, body: Buffer) => createHash(format).update(`blob ${body.length}\0`).update(body).digest("hex");

/** A file's git id over its raw bytes, streamed: git's own filters and stat cache play no part. */
export async function hashFile(file: string, bytes: number, format: string): Promise<string> {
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
export async function readDisk(tree: string, format: string, skip: (rel: string, isDir: boolean) => boolean, known?: ReadonlyMap<string, Entry>): Promise<{ files: Map<string, FileState>; emptyDirs: string[] }> {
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
export function gitStateOf(gitDir: string): string {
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
  // Its removal moves that directory with one rename, or not at all.
  if (fs.statSync(gitDir).dev !== fs.statSync(tree).dev) stay("its git directory is on another disk");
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

export const freeBytes = async () => { const { bavail, bsize } = await fsp.statfs(codecastDirOnDisk()); return bavail * bsize; };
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
