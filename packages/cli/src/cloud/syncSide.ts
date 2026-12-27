/**
 * One side of a sync between a laptop and a cloud host: the same program on
 * both machines, so the two sides always agree on what travels and how a
 * change lands.
 *
 * What travels is the whole working folder: tracked, untracked AND gitignored
 * files (a local config, a data file), because both machines are the person's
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
 *             So does an untracked file named like a credential, unless the
 *             project's copy list or an `always` pattern names the file itself
 *
 * Untracked agent config (.claude, .codex, … folders, CLAUDE.local.md and
 * the like, .mcp.json) is the home mirror's: it carries it with host paths
 * rewritten, so this program leaves it on each machine without naming it.
 *
 * A tracked file always travels, whatever its size or folder: leaving one out
 * would read as a deletion on the other side. `always` patterns lift any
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
import * as proc from "../proc.js";
import { promisify } from "node:util";
import { shq, sshBase, sshDestination, type RemoteHost } from "../remote/session-move.js";
import { describeSyncSkipped, type SyncSkipReason } from "@codecast/shared/contracts";
import { leaveBehindNames } from "../remote/leaveBehind.js";
import { AGENT_CONTEXT_ROOTS, CREDENTIAL_FILE_NAMES, INSTRUCTION_FILE_RE, MEDIA_FILE_RE, NATIVE_BINARY_MAGICS } from "./mirror/discovery.js";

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

export const SYNC_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const SYNC_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

export interface SyncScope {
  always?: string[];
  never?: string[];
  /** The setup files the project names (`[setup] copy`): a credential among them travels. */
  copyList?: string[];
  /** The project leaves named settings out of copies (workspace/leftOut.ts). A sync carries a file whole, so its setup and credential files stay on each machine, whatever names them. */
  setupStays?: boolean;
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
  /** Cut to `skippedLimit`, but every credential file is in it. */
  skipped: Skipped[];
  skippedCount: number;
  /** With `agentPaths`: the untracked agent config the snapshot leaves to the home mirror. */
  agentPaths?: string[];
  /** With `listOnly`: the untracked files that would travel (tree is then empty). */
  untrackedCount?: number;
  untrackedBytes?: number;
}

/**
 * `sentApart` (a cloud start): setup files the caller sends by a step of its
 * own. A credential among them is out of the snapshot and not reported as left.
 *
 * `credentials`: the untracked files named like a credential under `paths`, of
 * which a file named by its own path is none, unless `scope.setupStays`.
 */
export type SideRequest =
  | { op: "snapshot"; cwd: string; scope?: SyncScope; commit?: boolean; ref?: string; skippedLimit?: number; agentPaths?: boolean; listOnly?: boolean; sentApart?: string[] }
  | { op: "land"; cwd: string; scope?: SyncScope; sha: string; expectTree: string; moveHead?: string; backupPrefix?: string }
  | { op: "ls"; cwd: string; paths: string[] }
  | { op: "credentials"; cwd: string; scope?: SyncScope; paths: string[] };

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
// Files named like a credential stay when untracked. The copy list lifts what it
// names, folders whole; an always pattern lifts one only by naming the file, never
// by naming a folder around it.
const trimmed = (list) => (list || []).map((p) => String(p).replace(/^\.\//, "").replace(/\/+$/, "")).filter(Boolean);
const CREDENTIAL_RE = new RegExp(patterns(req.credentialPatterns).map((m) => m.re.source).join("|"), "i");
const within = (list, rel) => list.some((p) => rel === p || rel.startsWith(p + "/"));
const sentApart = trimmed(req.sentApart), copyList = trimmed(scope.copyList);
const namesFile = trimmed(scope.always).filter((p) => !/^\**$/.test(p.split("/").pop()))
  .map((p) => ({ whole: globRe(p), last: globRe(p.split("/").pop()), base: !p.includes("/") }));
const isNamed = (rel) => { const name = rel.split("/").pop(); return namesFile.some((m) => m.last.test(name) && (m.base || m.whole.test(rel))); };
const isCredentialName = (rel) => {
  const named = rel.split("/").some((seg) => CREDENTIAL_RE.test(seg));
  if (scope.setupStays) return named || within(copyList, rel) || within(sentApart, rel);
  return named && !isNamed(rel) && (within(sentApart, rel) || !within(copyList, rel));
};
// A folder an always pattern names on the way to something inside it; a bare * or ** names none.
const namedFolders = trimmed(scope.always).map((p) => p.split("/"))
  .flatMap((segs) => segs.slice(0, -1).map((seg, i) => ({ seg, depth: i + 1, re: globRe(segs.slice(0, i + 1).join("/")), last: globRe(seg), deep: segs.slice(0, i + 1).includes("**") })))
  .filter((f) => !/^\**$/.test(f.seg));
const namedOnTheWay = (rel) => { const segs = rel.split("/"); return namedFolders.some((f) => (f.deep || f.depth === segs.length) && f.last.test(segs[segs.length - 1]) && f.re.test(rel)); };
// A dir some always pattern reaches into must be walked, not skipped whole.
const alwaysInside = (rel) => (scope.always || []).some((p) => String(p).replace(/^\.\//, "").startsWith(rel + "/"));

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
  // A folder named like a credential store is left whole, unless something in it may travel.
  const mayHoldMore = (rel) => (!scope.setupStays && namedOnTheWay(rel)) || (scope.setupStays ? [[...indexed]] : [copyList, sentApart, [...indexed]]).some((l) => l.some((p) => p.startsWith(rel + "/")));
  for (const f of indexed) if (isCredential(f)) throw new Error("git tracks " + f + ", a file that must stay on its own machine; nothing was copied");
  const skipped = [], untracked = [], silent = [];
  // inRebuilt: walking a rebuilt folder only because an always pattern reaches into it.
  const walk = async (rel, inRebuilt) => {
    let entries;
    try { entries = await fsp.readdir(path.join(cwd, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.name === ".git" || e.name === ".DS_Store") continue;
      if (MACHINE.includes(r)) continue;
      if (isCredential(r)) {
        if (e.isSymbolicLink() && fs.existsSync(path.join(cwd, r))) throw new Error(r + " is a link, so a file that must stay on its own machine may also be here under another name; nothing was copied");
        skipped.push({ path: e.isDirectory() ? r + "/" : r, reason: "credential" });
        continue;
      }
      const through = e.isSymbolicLink() && credentialThrough(r);
      if (through) throw new Error(through + " is reached through the link " + r + ", so a file that must stay on its own machine may also be here under another name; nothing was copied");
      if (!indexed.has(r) && isCredentialName(r) && !(e.isDirectory() && mayHoldMore(r))) {
        if (within(sentApart, r)) silent.push(r);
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
        const rebuilt = !lifted && (REBUILT.has(e.name) || /^dist-/.test(e.name) || fs.existsSync(path.join(cwd, r, "pyvenv.cfg")));
        if (rebuilt && !alwaysInside(r)) { skipped.push({ path: r + "/", reason: "rebuilt" }); continue; }
        // No always pattern lifts a bare repository: its objects can hold a credential file under no name this walk sees.
        const bare = ["HEAD", "objects", "refs"].every((n) => fs.existsSync(path.join(cwd, r, n)));
        if (bare || (fs.existsSync(path.join(cwd, r, ".git")) && !lifted)) { skipped.push({ path: r + "/", reason: "repo" }); continue; }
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
  // First, so a capped list still names them.
  skipped.sort((a, b) => (b.reason === "credential") - (a.reason === "credential"));
  // Never cut from the list: a sync must know each one to keep it out of the comparison.
  const limit = Math.max(req.skippedLimit || 200, skipped.filter((s) => s.reason === "credential").length);
  let total = untracked.reduce((n, f) => n + f.bytes, 0);
  if (total > maxTotal) {
    for (const f of untracked.filter((f) => !f.lifted).sort((a, b) => b.bytes - a.bytes)) {
      if (total <= maxTotal) break;
      total -= f.bytes;
      f.drop = true;
      skipped.push({ path: f.path, reason: "total", bytes: f.bytes });
    }
  }
  // listOnly: what would travel and what stays, without hashing a byte (a dry run).
  if (req.listOnly) {
    const kept = untracked.filter((f) => !f.drop);
    return { tree: "", head, branch, skipped: skipped.slice(0, limit), skippedCount: skipped.length, untrackedCount: kept.length, untrackedBytes: kept.reduce((n, f) => n + f.bytes, 0), ...(req.agentPaths ? { agentPaths: silent } : {}) };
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
    const late = (await git(["ls-files", "-z"], { env })).stdout.split("\0").filter((f) => f && !indexed.has(f) && isCredentialName(f));
    if (late.length) await git(["update-index", "--force-remove", "-z", "--stdin"], { env, input: late.join("\0") });
    const tree = await out(["write-tree"], { env });
    const res = { tree, head, branch, skipped: skipped.slice(0, limit), skippedCount: skipped.length };
    if (req.agentPaths) res.agentPaths = silent;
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
async function applyDiff(from, to) {
  const raw = (await git(["diff-tree", "-r", "-z", "--no-renames", from, to])).stdout.split("\0");
  const edits = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const meta = raw[i].replace(/^:/, "").split(" ");
    if (meta.length < 5) continue;
    edits.push({ mode: meta[1], sha: meta[3], status: meta[4], path: raw[i + 1] });
  }
  // A folder one of these files replaces is removed whole. What only this machine has in it, a key left out of the
  // snapshot say, would go with it: nothing is written then. Only what a machine rebuilds itself may go.
  const onlyHere = (dir, had) => {
    for (const e of fs.readdirSync(path.join(cwd, dir), { withFileTypes: true })) {
      const r = dir + "/" + e.name;
      if (had.has(r) || e.name === ".DS_Store" || (e.isDirectory() && REBUILT.has(e.name))) continue;
      const found = e.isDirectory() ? onlyHere(r, had) : r;
      if (found) return found;
    }
    return null;
  };
  for (const e of edits) {
    if (e.status === "D" || e.mode === "160000") continue;
    let st; try { st = fs.lstatSync(path.join(cwd, e.path)); } catch { continue; }
    if (!st.isDirectory()) continue;
    const had = new Set((await git(["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", "--full-tree", from, "--", e.path])).stdout.split("\0"));
    const kept = onlyHere(e.path, had);
    if (kept) throw new Error(e.path + " is a file on the other machine and a folder here that holds " + kept + ", which is only on this machine; move one of them, nothing was changed");
  }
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
    const abs = path.join(cwd, e.path);
    try { fs.unlinkSync(abs); } catch (err) { if (err.code !== "ENOENT") throw err; }
    touched.push(e.path);
    for (let d = path.dirname(abs); d.length > cwd.length; d = path.dirname(d)) { try { fs.rmdirSync(d); } catch { break; } }
  }
  for (const e of edits.filter((x) => x.status !== "D")) {
    const abs = path.join(cwd, e.path);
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

async function land() {
  const now = await snapshot(false);
  if (now.tree !== req.expectTree) return { landed: false, reason: "moved", tree: now.tree };
  const tree = await out(["rev-parse", req.sha + "^{tree}"]);
  const changed = await applyDiff(req.expectTree, tree);
  let backupRef;
  if (req.moveHead) {
    const head = await out(["rev-parse", "HEAD"]);
    if (head !== req.moveHead) {
      const kept = (await git(["merge-base", "--is-ancestor", head, req.moveHead], { ok: [1] })).code === 1;
      if (kept && req.backupPrefix) { backupRef = req.backupPrefix + "/" + Date.now(); await git(["update-ref", backupRef, head]); }
      await git(["update-ref", "--no-deref", "HEAD", req.moveHead]);
      await git(["reset", "-q", "--mixed", req.moveHead]);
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

async function credentialsUnder() {
  const listed = await git(["ls-files", "-z"], { ok: [128] });
  const indexed = new Set(listed.stdout.split("\0").filter(Boolean));
  const found = [];
  const look = async (rel) => {
    for (const e of await fsp.readdir(path.join(cwd, rel), { withFileTypes: true }).catch(() => [])) {
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.name === ".git" || MACHINE.includes(r)) continue;
      if (e.isDirectory()) await look(r);
      else if (!indexed.has(r) && isCredentialName(r)) found.push(r);
    }
  };
  for (const p of trimmed(req.paths)) {
    if (scope.setupStays && !indexed.has(p) && isCredentialName(p) && !fs.statSync(path.join(cwd, p), { throwIfNoEntry: false })?.isDirectory()) found.push(p);
    await look(p === "." ? "" : p);
  }
  return found;
}

if (req.op === "snapshot") return await snapshot(req.commit, req.ref);
if (req.op === "land") return await land();
if (req.op === "ls") return await ls();
if (req.op === "credentials") return await credentialsUnder();
throw new Error("unknown op " + req.op);
`;

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;
const localRequire = createRequire(import.meta.url);

function withConstants(req: SideRequest): object {
  // Throws when this machine's own list cannot be read, so nothing is copied on a guess.
  return { ...req, credentialPatterns: CREDENTIAL_FILE_NAMES, credentials: req.op === "ls" || req.op === "credentials" ? [] : leaveBehindNames(), rebuilt: SYNC_REBUILT_DIRS, machine: SYNC_MACHINE_DIRS, media: MEDIA_FILE_RE.source, magics: NATIVE_BINARY_MAGICS, agentRoots: AGENT_CONTEXT_ROOTS.filter((r) => !r.includes("/")), instruction: INSTRUCTION_FILE_RE.source, defaults: { maxFile: SYNC_MAX_FILE_BYTES, maxTotal: SYNC_MAX_TOTAL_BYTES } };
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

/** Run one side's operation on a host over its ssh connection. */
export async function runRemoteSide<T = unknown>(host: RemoteHost, req: SideRequest, timeoutMs = 120_000): Promise<T> {
  try {
    const { stdout } = await execFileAsync("ssh", [...sshBase(host), sshDestination(host), remoteSideCommand(req)], { encoding: "utf-8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout.trim().split("\n").pop() || "null") as T;
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const detail = (proc.lastErrorLine(err.stderr) || err.message || String(e)).slice(0, 300);
    throw new Error(`on the host: ${detail}`);
  }
}

/** One line per skipped path, the way status and the chip name it. */
export const describeSkipped = describeSyncSkipped;
