/**
 * One side of a sync between a laptop and a cloud host: the same program on
 * both machines, so the two sides always agree on what travels and how a
 * change lands.
 *
 * What travels is the whole working folder: tracked, untracked AND gitignored
 * files (a local config, a scratch note), because both machines are the person's
 * own. Only what is wrong to copy stays behind, each for a reason the person
 * can see in `cast sync status`:
 *
 *   rebuilt   dependency and build folders (node_modules, .venv, target, …),
 *             which the host's own install rebuilds for its own platform
 *   media     an untracked audio or video file (renders, recordings): the
 *             bulk of most working folders and rarely what an agent reads
 *   binary    an untracked compiled program (a built CLI): it runs only on
 *             the machine it was built for
 *   large     one untracked file over the per-file limit
 *   total     the largest untracked files, while the lot is over the total limit
 *   live      a file a running process owns (a socket, a database journal)
 *   repo      a nested repository (it has its own history to move)
 *   special   a device or fifo
 *   never     a path the person's `never` patterns name
 *   credential  a file that stays on its own machine (remote/leaveBehind.ts);
 *             no `always` pattern lifts it, and one git tracks stops the read.
 *             A cloud start (`credentialNames`) also leaves untracked files
 *             named like a credential, unless a pattern names the file itself.
 *             A live sync (`held`) leaves tracked ones too: no tree of either
 *             side holds one, so none is ever compared, written or deleted.
 *             What changes one is a commit HEAD moves to, and only where the
 *             file is still as the commit before had it
 *
 * Untracked agent config (.claude, .codex, … folders, CLAUDE.local.md and
 * the like, .mcp.json) is the home mirror's: it carries it with host paths
 * rewritten, so this program leaves it on each machine without naming it.
 *
 * Any other tracked file always travels, whatever its size or folder: leaving
 * one out would read as a deletion on the other side. `always` patterns lift any
 * default rule.
 *
 * The program is a JS string run the same way on both machines (an async
 * function of `require`, the child process module and the request): in
 * process here, through `bun -e` on the host. In process its spawns go through
 * proc.ts like every other spawn in this process; the host has no proc.ts, so
 * its boot hands over the builtin. A host runs whatever cast version it has,
 * so shipping the program with each request keeps the two sides in step
 * without an update.
 */

import { createRequire } from "node:module";
import { SYNC_IGNORED_RE, SYNC_UNSAFE_RE } from "./syncPaths.js";
import * as proc from "../proc.js";
import { promisify } from "node:util";
import { shq, sshBase, sshDestination, type RemoteHost } from "../remote/session-move.js";
import { describeSyncSkipped, type SyncSkipReason } from "@codecast/shared/contracts";
import { leaveBehindNames } from "../remote/leaveBehind.js";
import { HELD_RE } from "../snapshotFiles.js";
import { AGENT_CONTEXT_ROOTS, INSTRUCTION_FILE_RE, MEDIA_FILE_RE, NATIVE_BINARY_MAGICS } from "./mirror/discovery.js";

/**
 * What every command the laptop runs on a host starts with: a non-interactive
 * ssh shell reads no profile, so bun, cast and (on a Mac host) Homebrew's
 * tools are on PATH only if the command puts them there. Spelled once here.
 */
export const HOST_PATH_EXPORT = 'export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"';

const execFileAsync = promisify(proc.execFile);

/** Folders the host rebuilds itself: never copied unless an `always` pattern names them. */
export const SYNC_REBUILT_DIRS: readonly string[] = [
  "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox",
  "target", "dist", "build", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", ".parcel-cache",
  ".gradle", "Pods", "DerivedData", ".expo", ".dart_tool", "coverage", ".terraform", ".vercel", ".wrangler",
];

/**
 * Per-machine state inside a repo that never travels and is not worth naming:
 * codecast's workspace profiles, worktrees and setup logs, the worktrees
 * other agent tools keep there (Claude Code's, Conductor's), each a whole
 * checkout of its own, and a local Convex backend's database.
 */
export const SYNC_MACHINE_DIRS: readonly string[] = [".codecast/workspaces", ".codecast/worktrees", ".codecast/logs", ".claude/worktrees", ".conductor", ".convex/local"];

/** The ones among them that hold work of the checkout itself, which a clean-up must not take for nothing. */
const MACHINE_DIRS_WITH_DATA: readonly string[] = [".conductor", ".convex/local"];

export const SYNC_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const SYNC_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

export interface SyncScope {
  always?: string[];
  never?: string[];
  /** Setup files of a project that leaves settings out of its copies (workspace/leftOut.ts). A sync and a start's seed carry a file whole, so these stay like files named like a credential, and no always pattern lifts either. */
  setup?: string[];
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export type SkipReason = SyncSkipReason;
export interface Skipped { path: string; reason: SkipReason; bytes?: number }

export interface SnapshotResult {
  tree: string;
  /** The snapshot commit (parent HEAD), when asked for one. */
  sha?: string;
  head: string;
  branch: string;
  skipped: Skipped[];
  skippedCount: number;
  /** With `agentPaths`: the untracked agent config the snapshot leaves to the home mirror. */
  agentPaths?: string[];
  /** With `agentOwn`: every file in that config, and each repository in it as its folder with a slash. */
  agentFiles?: string[];
  /** With `machineData`: the per-machine folders that hold files of this checkout's own. */
  machineData?: string[];
  /** Folders that could not be read, so nothing below them is in any list here. */
  unreadable?: string[];
  /** With `listOnly`: the untracked files that would travel (tree is then empty). */
  untrackedCount?: number;
  untrackedBytes?: number;
  /** With `held`: the files on disk left out by name, `stamp` changing when the file does. */
  held?: Array<{ path: string; stamp: string }>;
  /** With `held`: names what HEAD holds of such files, to tell a commit that changed one. */
  committed?: string;
}

/**
 * `credentialNames` (a cloud start): untracked files named like a credential
 * stay too. Those under a `sentApart` path are not reported as left, since the
 * caller sends them by a step of its own. `held` (a live sync): tracked ones
 * stay as well. Both sides of a sync ask with the same flags, or each would
 * read the other's rule as a change. `followFrom` (with `moveHead`): the commit
 * whose version of such a file a copy nobody edited still has. `unheld` is a tree without such files, and
 * which of `paths` are not among them. `agentOwn`: list the agent config's files, without these paths,
 * which agent programs keep for themselves. `machineData`: name the per-machine folders with files of their own.
 */
export type SideRequest =
  | { op: "snapshot"; cwd: string; scope?: SyncScope; commit?: boolean; ref?: string; skippedLimit?: number; agentPaths?: boolean; agentOwn?: string[]; machineData?: boolean; listOnly?: boolean; credentialNames?: { sentApart: string[] }; held?: boolean }
  | { op: "land"; cwd: string; scope?: SyncScope; sha: string; expectTree: string; moveHead?: string; backupPrefix?: string; held?: boolean; followFrom?: string }
  | { op: "unheld"; cwd: string; scope?: SyncScope; held: true; tree: string; paths?: string[] }
  | { op: "ls"; cwd: string; paths: string[] };

export type LandResult =
  | { landed: true; tree: string; changed: string[]; backupRef?: string }
  | { landed: false; reason: "moved"; tree: string };

export interface LsEntry { path: string; kind: "file" | "dir" | "link" | "missing"; bytes?: number }

/**
 * The program. Plain JS (no types, no template interpolation) because it runs
 * verbatim on the host. Every git call is async: in the daemon this runs on
 * the event loop, and a synchronous walk of a big tree would stall it.
 */
export const SYNC_SIDE_PROGRAM = String.raw`
const fs = require("node:fs"), fsp = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const REBUILT = new Set(req.rebuilt);
const MACHINE = req.machine;
const LIVE_RE = /(?:\.sock|\.pid|-journal|\.db-wal|\.db-shm|\.sqlite-wal|\.sqlite-shm)$/;
const MEDIA_RE = new RegExp(req.media, "i");
// Agent config the home mirror carries, host paths rewritten (cloud/mirror):
// a verbatim copy from here would be a stranger's file to it. Untracked only.
const AGENT_ROOTS = new Set(req.agentRoots);
const INSTRUCTION_RE = new RegExp(req.instruction, "i");
const MAGICS = new Set(req.magics);
// Only files this big are opened to check: small ones are cheap to carry whatever they are.
const BINARY_CHECK_BYTES = 256 * 1024;
const cwd = req.cwd;
const scope = req.scope || {};
const maxFile = scope.maxFileBytes || req.defaults.maxFile;
const maxTotal = scope.maxTotalBytes || req.defaults.maxTotal;

function git(args, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const child = cp.spawn("git", ["-C", cwd].concat(args), { env: Object.assign({}, process.env, opts.env || {}), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const out = [], err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      const stdout = Buffer.concat(out).toString("utf8"), stderr = Buffer.concat(err).toString("utf8");
      if (code !== 0 && !(opts.ok || []).includes(code)) reject(new Error("git " + args[0] + ": " + (stderr.trim().split("\n").pop() || "exit " + code)));
      else resolve({ stdout, stderr, code });
    });
    child.stdin.end(opts.input || "");
  });
}
const out = async (args, opts) => (await git(args, opts)).stdout.trim();

function globRe(p) {
  let s = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") { if (p[i + 1] === "*") { s += ".*"; i++; if (p[i + 1] === "/") i++; } else s += "[^/]*"; }
    else if (c === "?") s += "[^/]";
    else s += c.replace(/[.+^$(){}|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + s + "(?:/.*)?$");
}
const patterns = (list) => (list || []).map((p) => String(p).replace(/^\.\//, "").replace(/\/+$/, "")).filter(Boolean).map((p) => p.includes("/") ? { re: globRe(p) } : { re: globRe(p), base: true });
const always = patterns(scope.always), never = patterns(scope.never);
const matches = (list, rel) => list.some((m) => m.re.test(rel) || (m.base && rel.split("/").some((seg) => m.re.test(seg))));
// [setup.starter] paths of this side's repository stay on their own machine too (workspace/starter.ts), read here
// from its manifests and its main checkout's, so both sides leave them whichever machine built the request. A link a
// checkout hook left at one, leading to the main checkout's same file, stays with them and stops nothing.
const STARTER = await (async () => {
  const none = { names: [], top: null, main: null };
  if (req.op === "ls") return none;
  let top, common;
  try { [top, common] = (await out(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])).split("\n"); } catch { return none; }
  const main = path.basename(common) === ".git" ? path.dirname(common) : null;
  const names = [];
  for (const dir of [top, main]) {
    if (!dir) continue;
    const file = path.join(dir, ".codecast", "workspace.toml");
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) continue; throw new Error(file + " cannot be read, so the files to leave behind are unknown; nothing was copied"); }
    if (!/starter/i.test(text)) continue;
    let setup;
    try { setup = (Bun.TOML.parse(text) || {}).setup; } catch { throw new Error(file + " cannot be read, so the files to leave behind are unknown; nothing was copied"); }
    for (const key of Object.keys((setup && setup.starter) || {})) {
      const n = key.split("/").filter((p) => p && p !== ".").join("/");
      if (n && !names.includes(n)) names.push(n);
    }
  }
  return { names, top, main };
})();
req.credentials = req.credentials.concat(STARTER.names.filter((n) => !req.credentials.includes(n)));
const starterLinkToMain = (rel) => {
  if (!STARTER.main || !STARTER.top) return false;
  const inRepo = path.relative(STARTER.top, path.join(cwd, rel));
  if (!STARTER.names.some((n) => fold(n) === fold(inRepo))) return false;
  try { return fs.realpathSync(path.join(cwd, rel)) === fs.realpathSync(path.join(STARTER.main, inRepo)); } catch { return false; }
};
// Credential files that stay on their own machine, matched as remote/leaveBehind.ts isLeftBehind does.
const fold = (p) => p.normalize("NFC").toLowerCase();
const credentials = req.credentials.map(fold);
const roots = [...new Set([cwd, fs.existsSync(cwd) ? fs.realpathSync(cwd) : cwd])];
const isCredential = (rel) => { const under = fold("/" + rel + "/"); return credentials.some((n) => roots.some((r) => fold(path.join(r, rel)).endsWith("/" + n)) || under.includes("/" + n + "/")); };
// The credential file reached through the link at rel, a folder on the way to it: its contents are then somewhere under another name too.
const credentialThrough = (rel) => {
  const file = fold(path.join(cwd, rel));
  for (const n of req.credentials) {
    const parts = n.split("/");
    for (let i = 1; i < parts.length; i++) {
      const rest = parts.slice(i).join("/");
      if (file.endsWith("/" + fold(parts.slice(0, i).join("/"))) && fs.existsSync(path.join(cwd, rel, rest))) return rel + "/" + rest;
    }
  }
  return null;
};
// Untracked files named like a credential, when the caller leaves those too. An
// always pattern lifts one only by naming the file, never by naming a folder around it.
const nameRe = req.heldRe ? new RegExp(req.heldRe, "i") : null;
const sentApart = ((req.credentialNames || {}).sentApart || []).map((p) => String(p).replace(/^\.\//, "").replace(/\/+$/, ""));
const isSentApart = (rel) => sentApart.some((p) => rel === p || rel.startsWith(p + "/"));
const namesFile = (scope.always || []).map((p) => String(p).replace(/^\.\//, "").replace(/\/+$/, "")).filter((p) => !/^\**$/.test(p.split("/").pop()))
  .map((p) => ({ whole: globRe(p), last: globRe(p.split("/").pop()), base: !p.includes("/") }));
const isNamed = (rel) => { const name = rel.split("/").pop(); return namesFile.some((m) => m.last.test(name) && (m.base || m.whole.test(rel))); };
const setupStays = (rel) => (scope.setup || []).some((p) => rel === p || rel.startsWith(p + "/"));
const isCredentialName = (rel) => !!nameRe && (setupStays(rel) || (nameRe.test(rel) && (!!scope.setup || !isNamed(rel))));
const heldOut = (rel) => !!req.held && isCredentialName(rel);
// A folder named like a credential is walked when an always pattern names it on the way to something inside, or
// the caller sends a file in it itself; a bare * or ** names no folder. What is inside is still judged one by one.
const namedFolders = (scope.always || []).map((p) => String(p).replace(/^\.\//, "").replace(/\/+$/, "").split("/"))
  .flatMap((segs) => segs.slice(0, -1).map((seg, i) => ({ seg, depth: i + 1, re: globRe(segs.slice(0, i + 1).join("/")), last: globRe(seg), deep: segs.slice(0, i + 1).includes("**") })))
  .filter((f) => !/^\**$/.test(f.seg));
const credentialInside = (rel) => { const segs = rel.split("/"); return sentApart.some((p) => p.startsWith(rel + "/")) || namedFolders.some((f) => (f.deep || f.depth === segs.length) && f.last.test(segs[segs.length - 1]) && f.re.test(rel)); };
// A dir some always pattern reaches into must be walked, not skipped whole.
const alwaysInside = (rel) => (scope.always || []).some((p) => String(p).replace(/^\.\//, "").startsWith(rel + "/"));

// No always pattern lifts a bare repository: its objects can hold a credential file under no name this walk sees.
const isBare = (r) => ["HEAD", "objects", "refs"].every((n) => fs.existsSync(path.join(cwd, r, n)));
const isRebuilt = (r, name) => REBUILT.has(name) || /^dist-/.test(name) || fs.existsSync(path.join(cwd, r, "pyvenv.cfg"));

// Every file at and under an agent config path, by the project's patterns. Throws when a folder cannot be read.
// A skill or a command may itself be called build or dist, so such names count as rebuilt only inside a skill.
function agentFilesUnder(r, own) {
  const st = fs.lstatSync(path.join(cwd, r), { throwIfNoEntry: false });
  if (!st) return [];
  const name = r.split("/").pop();
  if (!st.isDirectory()) return /\.(?:lock|pid|sock)$/.test(name) || name === ".DS_Store" ? [] : [r];
  if (isBare(r)) return [r + "/"];
  const files = fs.existsSync(path.join(cwd, r, ".git")) ? [r + "/"] : [];
  for (const e of fs.readdirSync(path.join(cwd, r), { withFileTypes: true })) {
    const at = r + "/" + e.name;
    if (e.name === ".git" || own.some((p) => at === p || at.endsWith("/" + p))) continue;
    const lifted = matches(always, at);
    if (!lifted && matches(never, at)) continue;
    const rebuilt = ["node_modules", "__pycache__", ".trash"].includes(e.name) || (/(?:^|\/)skills\/[^/]+\/./.test(at) && isRebuilt(at, e.name) && !fs.existsSync(path.join(cwd, at, "SKILL.md")));
    if (e.isDirectory() && rebuilt && !lifted && !alwaysInside(at)) continue;
    files.push(...agentFilesUnder(at, own));
  }
  return files;
}

// What a process leaves behind without content of its own.
const EMPTY_RE = /(?:\.sock|\.pid|-shm)$/;

// Whether a per-machine folder holds a file git does not track, by the project's patterns; what a process leaves
// behind without content of its own is none. Throws when a folder cannot be read.
function holdsData(r, indexed) {
  const st = fs.lstatSync(path.join(cwd, r), { throwIfNoEntry: false });
  if (!st || (!matches(always, r) && matches(never, r))) return false;
  if (!st.isDirectory()) return (st.isFile() || st.isSymbolicLink()) && !indexed.has(r) && !EMPTY_RE.test(r);
  return fs.readdirSync(path.join(cwd, r)).some((name) => holdsData(r + "/" + name, indexed));
}

// A file can vanish between the walk and git reading it (a deploy moving
// .env.local aside for a moment): the snapshot is taken again rather than lost.
async function snapshot(commit, ref) {
  for (let attempt = 0; ; attempt++) {
    try { return await snapshotOnce(commit, ref); }
    catch (err) { if (attempt >= 2 || !/unable to stat|No such file|does not exist|did not match/.test(String(err && err.message))) throw err; }
  }
}

async function snapshotOnce(commit, ref) {
  const [real, head, branch] = (await out(["rev-parse", "--path-format=absolute", "--git-path", "index", "HEAD", "--abbrev-ref", "HEAD"])).split("\n");
  const indexed = new Set((await git(["ls-files", "-z"])).stdout.split("\0").filter(Boolean));
  for (const f of indexed) if (isCredential(f)) throw new Error("git tracks " + f + ", a file that must stay on its own machine; nothing was copied");
  const skipped = [], untracked = [], silent = [], unreadable = [];
  // inRebuilt: walking a rebuilt folder only because an always pattern reaches into it.
  const walk = async (rel, inRebuilt) => {
    let entries;
    try { entries = await fsp.readdir(path.join(cwd, rel), { withFileTypes: true }); } catch (err) { if (err.code !== "ENOENT") unreadable.push(rel); return; }
    for (const e of entries) {
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.name === ".git" || e.name === ".DS_Store") continue;
      if (MACHINE.includes(r)) continue;
      if (isCredential(r)) {
        if (e.isSymbolicLink() && fs.existsSync(path.join(cwd, r)) && !starterLinkToMain(r)) throw new Error(r + " is a link, so a file that must stay on its own machine may also be here under another name; nothing was copied");
        skipped.push({ path: e.isDirectory() ? r + "/" : r, reason: "credential" });
        continue;
      }
      const through = e.isSymbolicLink() && credentialThrough(r);
      if (through) throw new Error(through + " is reached through the link " + r + ", so a file that must stay on its own machine may also be here under another name; nothing was copied");
      if (!indexed.has(r) && isCredentialName(r) && !(e.isDirectory() && !isSentApart(r) && credentialInside(r))) {
        if (isSentApart(r)) silent.push(r);
        else skipped.push({ path: e.isDirectory() ? r + "/" : r, reason: "credential" });
        continue;
      }
      const lifted = matches(always, r);
      if (inRebuilt && !lifted && !alwaysInside(r)) { if (!indexed.has(r)) skipped.push({ path: e.isDirectory() ? r + "/" : r, reason: "rebuilt" }); continue; }
      if (!lifted && matches(never, r)) { if (!indexed.has(r)) skipped.push({ path: e.isDirectory() ? r + "/" : r, reason: "never" }); continue; }
      if (e.isDirectory() && !lifted && AGENT_ROOTS.has(e.name)) { silent.push(r); continue; }
      // Left to the home mirror, except under .codecast/, which the mirror treats as codecast's own and never carries: those travel here.
      if (!e.isDirectory() && !lifted && !indexed.has(r) && !r.startsWith(".codecast/") && (INSTRUCTION_RE.test(e.name) || e.name === ".mcp.json")) { silent.push(r); continue; }
      if (e.isDirectory()) {
        // A Python virtualenv under any name (env/, .env-py/) is rebuilt like .venv.
        const rebuilt = !lifted && isRebuilt(r, e.name);
        if (rebuilt && !alwaysInside(r)) { skipped.push({ path: r + "/", reason: "rebuilt" }); continue; }
        if (isBare(r) || (fs.existsSync(path.join(cwd, r, ".git")) && !lifted)) { skipped.push({ path: r + "/", reason: "repo" }); continue; }
        await walk(r, inRebuilt || rebuilt);
      } else if (e.isSymbolicLink()) {
        if (!indexed.has(r)) untracked.push({ path: r, bytes: 0 });
      } else if (e.isFile()) {
        if (indexed.has(r)) continue;
        if (!lifted && LIVE_RE.test(e.name)) { skipped.push({ path: r, reason: "live" }); continue; }
        if (!lifted && MEDIA_RE.test(e.name)) { let st; try { st = await fsp.lstat(path.join(cwd, r)); } catch { continue; } skipped.push({ path: r, reason: "media", bytes: st.size }); continue; }
        let st; try { st = await fsp.lstat(path.join(cwd, r)); } catch { continue; }
        if (!lifted && st.size > maxFile) { skipped.push({ path: r, reason: "large", bytes: st.size }); continue; }
        if (!lifted && st.size >= BINARY_CHECK_BYTES) {
          const head = Buffer.alloc(4);
          try { const fd = fs.openSync(path.join(cwd, r), "r"); try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); } } catch {}
          if (head.subarray(0, 2).toString() === "MZ" || MAGICS.has(head.toString("hex"))) { skipped.push({ path: r, reason: "binary", bytes: st.size }); continue; }
        }
        untracked.push({ path: r, bytes: st.size, lifted });
      } else if (!indexed.has(r)) skipped.push({ path: r, reason: "special" });
    }
  };
  await walk("", false);
  const held = req.held ? skipped.filter((s) => s.reason === "credential" && !isCredential(s.path.replace(/\/$/, ""))).map((s) => s.path) : [];
  // First, so a capped list still names them.
  skipped.sort((a, b) => (b.reason === "credential") - (a.reason === "credential"));
  let total = untracked.reduce((n, f) => n + f.bytes, 0);
  if (total > maxTotal) {
    for (const f of untracked.filter((f) => !f.lifted).sort((a, b) => b.bytes - a.bytes)) {
      if (total <= maxTotal) break;
      total -= f.bytes;
      f.drop = true;
      skipped.push({ path: f.path, reason: "total", bytes: f.bytes });
    }
  }
  const asked = { ...(req.agentPaths ? { agentPaths: silent } : {}), ...(req.agentOwn ? { agentFiles: silent.flatMap((r) => agentFilesUnder(r, req.agentOwn)) } : {}), ...(req.machineData ? { machineData: req.machineWithData.filter((r) => holdsData(r, indexed)).map((r) => r + "/") } : {}), ...(unreadable.length ? { unreadable } : {}) };
  // listOnly: what would travel and what stays, without hashing a byte (a dry run).
  if (req.listOnly) {
    const kept = untracked.filter((f) => !f.drop);
    return { tree: "", head, branch, skipped: skipped.slice(0, req.skippedLimit || 200), skippedCount: skipped.length, untrackedCount: kept.length, untrackedBytes: kept.reduce((n, f) => n + f.bytes, 0), ...asked };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-sync-"));
  try {
    const idx = path.join(tmp, "index");
    // The real index carries the stat cache, so unchanged tracked files are not
    // re-read. The copy keeps the original's times: git trusts a cached stat
    // only for files older than the index itself, and a fresh mtime on the
    // copy would hide an edit made in the same second the index was written.
    if (fs.existsSync(real)) { fs.copyFileSync(real, idx); const st = fs.statSync(real); fs.utimesSync(idx, st.atime, st.mtime); }
    const env = { GIT_INDEX_FILE: idx };
    if (!fs.existsSync(idx)) await git(["read-tree", "HEAD"], { env });
    const specs = [".", ...MACHINE.map((d) => ":(exclude,literal)" + d)];
    for (const s of skipped) specs.push(":(exclude,literal)" + s.path.replace(/\/$/, ""));
    for (const d of silent) specs.push(":(exclude,literal)" + d);
    // By name too: one written after the walk must not slip into the add.
    for (const n of req.credentials) specs.push(":(exclude,icase,glob)**/" + n, ":(exclude,icase,glob)**/" + n + "/**");
    for (const f of untracked) if (f.drop) specs.push(":(exclude,literal)" + f.path);
    const list = path.join(tmp, "specs");
    fs.writeFileSync(list, specs.join("\0"));
    // -f: gitignored files travel too; the excludes above are what stays behind.
    await git(["add", "-A", "-f", "--pathspec-from-file=" + list, "--pathspec-file-nul"], { env });
    // A tracked file inside a skipped folder still travels as it is now.
    const tracked = [...indexed];
    const inside = [...skipped.filter((s) => s.path.endsWith("/")).map((s) => s.path.slice(0, -1)), ...silent].filter((d) => tracked.some((f) => f.startsWith(d + "/")));
    if (inside.length) {
      fs.writeFileSync(list, inside.join("\0"));
      await git(["add", "-u", "--pathspec-from-file=" + list, "--pathspec-file-nul"], { env });
    }
    // One written after the walk is taken out again: the names cannot be excludes, which would hold back an edit to one git tracks.
    if (nameRe) {
      // A live sync takes tracked ones out as well, and names those that are not as committed.
      if (req.held) for (const f of (await git(["diff-index", "--cached", "--no-renames", "--name-only", "-z", head, "--"], { env })).stdout.split("\0")) {
        if (f && indexed.has(f) && heldOut(f)) { held.push(f); skipped.unshift({ path: f, reason: "credential" }); }
      }
      const late = (await git(["ls-files", "-z"], { env })).stdout.split("\0").filter((f) => f && (req.held || !indexed.has(f)) && isCredentialName(f));
      if (late.length) await git(["update-index", "--force-remove", "-z", "--stdin"], { env, input: late.join("\0") });
    }
    const tree = await out(["write-tree"], { env });
    const res = { tree, head, branch, skipped: skipped.slice(0, req.skippedLimit || 200), skippedCount: skipped.length, ...asked };
    if (req.held) {
      res.held = held.map((p) => { let stamp = "gone"; try { const st = fs.lstatSync(path.join(cwd, p)); stamp = st.mtimeMs + ":" + st.size; } catch {} return { path: p, stamp }; });
      const rows = (await git(["ls-tree", "-r", "-z", "--full-tree", head])).stdout.split("\0").filter((e) => e && heldOut(e.slice(e.indexOf("\t") + 1)));
      res.committed = require("node:crypto").createHash("sha1").update(rows.join("\0")).digest("hex");
    }
    if (commit) {
      const date = (await out(["log", "-1", "--format=%cI", head])) || "1970-01-01T00:00:00Z";
      const id = { GIT_AUTHOR_NAME: "codecast", GIT_AUTHOR_EMAIL: "codecast@localhost", GIT_COMMITTER_NAME: "codecast", GIT_COMMITTER_EMAIL: "codecast@localhost", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
      res.sha = await out(["commit-tree", tree, "-p", head, "-m", "codecast wip snapshot", "-m", "codecast-branch: " + branch], { env: id });
      if (ref) await git(["update-ref", ref, res.sha]);
    }
    return res;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// Write only what differs between the tree as it is and the tree to land:
// untouched files keep their bytes and times, so an editor or a dev server
// here sees exactly the files that changed.
async function editsBetween(from, to) {
  const raw = (await git(["diff-tree", "-r", "-z", "--no-renames", from, to])).stdout.split("\0");
  const edits = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const meta = raw[i].replace(/^:/, "").split(" ");
    if (meta.length < 5) continue;
    edits.push({ was: meta[2], mode: meta[1], sha: meta[3], status: meta[4], path: raw[i + 1] });
  }
  return edits;
}

// Where an edit may write: the other machine named the path (cloud/syncPaths.ts).
const UNSAFE_RE = new RegExp(req.unsafe, "i"), IGNORED_RE = new RegExp(req.ignored, "g");
function placeFor(rel) {
  if (UNSAFE_RE.test(rel.replace(IGNORED_RE, ""))) throw new Error("refused to write " + JSON.stringify(rel) + ": it is git's own or outside the folder");
  let at = cwd;
  for (const part of rel.split("/").slice(0, -1)) {
    at = path.join(at, part);
    let st; try { st = fs.lstatSync(at); } catch { break; }
    if (st.isSymbolicLink()) throw new Error("refused to write " + JSON.stringify(rel) + ": " + part + " is a link here");
  }
  return path.join(cwd, rel);
}

const refuseUnsafe = (edits) => { for (const e of edits) if (UNSAFE_RE.test(e.path.replace(IGNORED_RE, ""))) placeFor(e.path); };

async function applyEdits(edits) {
  // All of them before the first write, and each again as it is written.
  refuseUnsafe(edits);
  const blobs = edits.filter((e) => e.status !== "D" && e.mode !== "160000").map((e) => e.sha);
  const bodies = new Map();
  if (blobs.length) {
    const out = await new Promise((resolve, reject) => {
      const child = cp.spawn("git", ["-C", cwd, "cat-file", "--batch"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      const chunks = [];
      child.stdout.on("data", (d) => chunks.push(d));
      child.on("error", reject);
      child.on("close", (code) => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error("git cat-file: exit " + code)));
      child.stdin.end([...new Set(blobs)].join("\n") + "\n");
    });
    let at = 0;
    while (at < out.length) {
      const nl = out.indexOf(10, at);
      const [sha, , size] = out.subarray(at, nl).toString().split(" ");
      const n = Number(size);
      bodies.set(sha, out.subarray(nl + 1, nl + 1 + n));
      at = nl + 1 + n + 1;
    }
  }
  const touched = [];
  for (const e of edits.filter((x) => x.status === "D")) {
    const abs = placeFor(e.path);
    try { fs.unlinkSync(abs); } catch (err) { if (err.code !== "ENOENT") throw err; }
    touched.push(e.path);
    for (let d = path.dirname(abs); d.length > cwd.length; d = path.dirname(d)) { try { fs.rmdirSync(d); } catch { break; } }
  }
  for (const e of edits.filter((x) => x.status !== "D")) {
    const abs = placeFor(e.path);
    touched.push(e.path);
    if (e.mode === "160000") { fs.mkdirSync(abs, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    // A folder where a file now goes (or the other way) gives way first.
    try { const st = fs.lstatSync(abs); if (st.isDirectory()) fs.rmSync(abs, { recursive: true, force: true }); } catch {}
    const tmp = path.join(path.dirname(abs), ".codecast-sync-" + process.pid + "-" + path.basename(abs));
    if (e.mode === "120000") { try { fs.unlinkSync(tmp); } catch {} fs.symlinkSync(bodies.get(e.sha).toString(), tmp); }
    else fs.writeFileSync(tmp, bodies.get(e.sha), { mode: e.mode === "100755" ? 0o755 : 0o644 });
    if (e.mode !== "120000") fs.chmodSync(tmp, e.mode === "100755" ? 0o755 : 0o644);
    fs.renameSync(tmp, abs);
  }
  return touched;
}

// What under a folder is only on this machine, or null: what had, the files of its last snapshot, lacks. Of what the
// machine makes again only a file that stays on it counts, and what a process leaves behind without content never does.
function staysInside(rel, had, rebuilt) {
  for (const e of fs.readdirSync(path.join(cwd, rel), { withFileTypes: true })) {
    const r = rel + "/" + e.name;
    if (heldOut(r) || isCredential(r)) return r;
    if (e.isDirectory()) {
      const again = rebuilt || isRebuilt(r, e.name);
      if (!again && (isBare(r) || fs.existsSync(path.join(cwd, r, ".git")))) return r + "/";
      const inside = staysInside(r, had, again);
      if (inside) return inside;
    } else if (!rebuilt && !had.has(r) && e.name !== ".DS_Store" && !EMPTY_RE.test(r)) return r;
  }
  return null;
}

// Files a live sync leaves out, where a newer commit has them otherwise: one still as the old commit had it takes the
// new version. One a person changed, removed or made here stays as it is, and a commit that drops one deletes nothing.
async function heldEdits(from, to) {
  const res = [];
  for (const e of await editsBetween(from, to)) {
    if (!heldOut(e.path) || e.status === "D" || e.mode === "160000") continue;
    let st = null;
    try { st = fs.lstatSync(path.join(cwd, e.path)); } catch (err) { if (err.code !== "ENOENT") continue; }
    if (e.status === "A" ? !st : st && st.isFile() && (await out(["hash-object", "--no-filters", "--", e.path])) === e.was) res.push(e);
  }
  return res;
}

async function unheld() {
  const paths = (req.paths || []).filter((p) => !heldOut(p));
  const drop = (await git(["ls-tree", "-r", "-z", "--name-only", "--full-tree", req.tree])).stdout.split("\0").filter((f) => f && heldOut(f));
  if (!drop.length) return { tree: req.tree, paths };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-sync-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
    await git(["read-tree", req.tree], { env });
    await git(["update-index", "--force-remove", "-z", "--stdin"], { env, input: drop.join("\0") });
    return { tree: await out(["write-tree"], { env }), paths };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// Throws, before anything is written, when an edit would take what is only on this machine: a file it lands on, a file
// where it needs a folder, or a folder that gives way to a file.
async function refuseLoss(edits) {
  const stays = (what) => { throw new Error(what + ", which stays on this one; nothing was changed"); };
  const replaces = (e, rel) => stays("the other machine's " + e.path + " would replace the file " + rel);
  // Nothing is there either when a file is on the way to it.
  const lstat = (rel) => { try { return fs.lstatSync(path.join(cwd, rel)); } catch (err) { if (err.code === "ENOENT" || err.code === "ENOTDIR") return null; throw err; } };
  const fold = (rel) => rel.normalize("NFC").toLowerCase();
  const going = new Map();
  for (const e of edits) if (e.status === "D") going.set(fold(e.path), [...(going.get(fold(e.path)) || []), e.path]);
  // Whether the edits delete what is at a path. A disk that ignores case finds a file under its old name and its new one.
  const goes = (rel, st) => (going.get(fold(rel)) || []).some((old) => { const was = old === rel ? st : lstat(old); return !!was && was.dev === st.dev && was.ino === st.ino; });
  refuseUnsafe(edits);
  for (const e of edits) {
    if (e.status === "D") continue;
    if (e.status === "A") {
      // The first on the way that is no folder: gone or going, it leaves nothing below it to look at.
      const at = e.path.split("/").slice(0, -1).map((_, n, all) => all.slice(0, n + 1).join("/")).find((r) => !lstat(r)?.isDirectory());
      const way = at && lstat(at);
      if (way && !goes(at, way)) replaces(e, at);
      if (at) continue;
    }
    const st = lstat(e.path);
    if (!st) continue;
    if (!st.isDirectory()) {
      if (e.status !== "A" || goes(e.path, st) || EMPTY_RE.test(e.path)) continue;
      if (st.isFile() && (await out(["hash-object", "--no-filters", "--", e.path])) === e.sha) continue;
      replaces(e, e.path);
    }
    if (e.mode === "160000") continue;
    const had = new Set((await git(["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", "--full-tree", req.expectTree, "--", e.path])).stdout.split("\0"));
    const inside = fs.existsSync(path.join(cwd, e.path, ".git")) ? e.path + "/.git" : staysInside(e.path, had);
    if (inside) stays(e.path + " is a file on the other machine and a folder here that holds " + inside);
  }
}

async function land() {
  const now = await snapshot(false);
  if (now.tree !== req.expectTree) return { landed: false, reason: "moved", tree: now.tree };
  const tree = await out(["rev-parse", req.sha + "^{tree}"]);
  const edits = await editsBetween(req.expectTree, tree);
  await refuseLoss(edits);
  const changed = await applyEdits(edits);
  let backupRef;
  if (req.moveHead) {
    const head = await out(["rev-parse", "HEAD"]);
    if (head !== req.moveHead) {
      const kept = (await git(["merge-base", "--is-ancestor", head, req.moveHead], { ok: [1] })).code === 1;
      if (kept && req.backupPrefix) { backupRef = req.backupPrefix + "/" + Date.now(); await git(["update-ref", backupRef, head]); }
      const follow = req.held && req.followFrom ? await heldEdits(req.followFrom, req.moveHead) : [];
      await git(["update-ref", "--no-deref", "HEAD", req.moveHead]);
      await git(["reset", "-q", "--mixed", req.moveHead]);
      changed.push(...await applyEdits(follow));
    }
  }
  return { landed: true, tree, changed: changed.slice(0, 500), backupRef };
}

async function ls() {
  const res = [];
  for (const p of req.paths) {
    const abs = p.startsWith("/") ? p : path.join(cwd, p);
    let st; try { st = await fsp.lstat(abs); } catch { res.push({ path: p, kind: "missing" }); continue; }
    if (st.isSymbolicLink()) res.push({ path: p, kind: "link" });
    else if (st.isDirectory()) {
      let bytes = 0;
      const du = async (d) => { for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) { const f = path.join(d, e.name); if (e.isDirectory()) await du(f); else if (e.isFile()) bytes += (await fsp.lstat(f)).size; } };
      await du(abs);
      res.push({ path: p, kind: "dir", bytes });
    } else res.push({ path: p, kind: "file", bytes: st.size });
  }
  return res;
}

if (req.op === "snapshot") return await snapshot(req.commit, req.ref);
if (req.op === "land") return await land();
if (req.op === "unheld") return await unheld();
if (req.op === "ls") return await ls();
throw new Error("unknown op " + req.op);
`;

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;
const localRequire = createRequire(import.meta.url);

function withConstants(req: SideRequest): object {
  // Throws when this machine's own list cannot be read, so nothing is copied on a guess.
  return { ...req, unsafe: SYNC_UNSAFE_RE.source, ignored: SYNC_IGNORED_RE.source, ...((req.op === "snapshot" && req.credentialNames) || (req.op !== "ls" && req.held) ? { heldRe: HELD_RE.source } : {}), credentials: req.op === "ls" ? [] : leaveBehindNames(), rebuilt: SYNC_REBUILT_DIRS, machine: SYNC_MACHINE_DIRS, machineWithData: MACHINE_DIRS_WITH_DATA, media: MEDIA_FILE_RE.source, magics: NATIVE_BINARY_MAGICS, agentRoots: AGENT_CONTEXT_ROOTS.filter((r) => !r.includes("/")), instruction: INSTRUCTION_FILE_RE.source, defaults: { maxFile: SYNC_MAX_FILE_BYTES, maxTotal: SYNC_MAX_TOTAL_BYTES } };
}

let compiled: ((...a: unknown[]) => Promise<unknown>) | null = null;

/** Run one side's operation on this machine. */
export async function runSide<T = unknown>(req: SideRequest): Promise<T> {
  compiled ??= new AsyncFunction("require", "cp", "req", SYNC_SIDE_PROGRAM);
  return (await compiled(localRequire, proc, withConstants(req))) as T;
}

/** What the host's boot passes as `cp`: the builtin itself, since proc.ts never reaches the host. */
const HOST_CHILD_PROCESS = "node:child_process";

/** The shell command that runs the same operation on a host (bun ships with every host). */
export function remoteSideCommand(req: SideRequest): string {
  const boot = `const F=Object.getPrototypeOf(async()=>{}).constructor;new F("require","cp","req",${JSON.stringify(SYNC_SIDE_PROGRAM)})(require,require(${JSON.stringify(HOST_CHILD_PROCESS)}),JSON.parse(process.argv[1])).then((r)=>process.stdout.write(JSON.stringify(r)),(e)=>{process.stderr.write(String(e&&e.message||e));process.exit(1)})`;
  return `${HOST_PATH_EXPORT}; bun -e ${shq(boot)} -- ${shq(JSON.stringify(withConstants(req)))}`;
}

/** The ids in a host's reply become arguments of git commands here, where one that starts with a dash would be an option. */
export function checkedReply<T>(reply: T): T {
  for (const key of ["tree", "sha", "head", "committed"] as const) {
    const id = (reply as Record<string, unknown> | null)?.[key];
    if (id !== undefined && id !== "" && !(typeof id === "string" && /^[0-9a-f]{40,64}$/.test(id))) throw new Error(`the reply's ${key} is not a git id`);
  }
  return reply;
}

/** Run one side's operation on a host over its ssh connection. */
export async function runRemoteSide<T = unknown>(host: RemoteHost, req: SideRequest, timeoutMs = 120_000): Promise<T> {
  try {
    const { stdout } = await execFileAsync("ssh", [...sshBase(host), sshDestination(host), remoteSideCommand(req)], { encoding: "utf-8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
    return checkedReply(JSON.parse(stdout.trim().split("\n").pop() || "null")) as T;
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const detail = (proc.lastErrorLine(err.stderr) || err.message || String(e)).slice(0, 300);
    throw new Error(`on the host: ${detail}`);
  }
}

/** One line per skipped path, the way status and the chip name it. */
export const describeSkipped = describeSyncSkipped;
