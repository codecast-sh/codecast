/**
 * A cloud session's working folder kept in step with a copy on this laptop
 * (`cast remote sync`, the web's "Mirror edits"): the laptop copy is a
 * worktree of the laptop's repo, and the two sides trade changes both ways.
 *
 * One tick reads both sides (cloud/syncSide.ts: the same program on each, so
 * both agree on what travels) and compares each with `base`, the last state
 * they agreed on:
 *
 *   neither moved     nothing happens
 *   one side moved    its change lands on the other
 *   both moved        a three-way merge of trees (git merge-tree, in object
 *                     space; neither folder is touched to merge): a clean
 *                     result lands on both; a conflicted file holds, each
 *                     side keeping its own version, and the rest flows
 *
 * A landing refuses when its side changed after it was read (syncSide's
 * check), so an edit made mid-tick is never overwritten: the tick is simply
 * retried. The laptop's HEAD follows the host's, where the agent commits; a
 * laptop commit it leaves behind is kept under a backup ref.
 *
 * Files named like a credential are in neither side's tree (syncSide's `held`),
 * so each machine keeps its own, and a new laptop copy takes them from the
 * checkout beside it (fillSyncCopy). A pattern that names one lets it travel.
 *
 * In `from_cloud` mode the laptop copy only watches: an edit made there
 * stops the sync and says where it is, instead of travelling.
 */

import { hooklessAdd, writeNewTreeStarters } from "../workspace/starter.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, spawn } from "../proc.js";
import { promisify } from "node:util";
import { shq, sshBase, sshDestination, sshShell, type RemoteHost } from "../remote/session-move.js";
import { GIT_PUSH } from "../gitPush.js";
import { refuseCommitsHolding } from "../remote/leaveBehind.js";
import { collectCopyFiles, copyEntriesOrUsual } from "../workspace/copyFiles.js";
import { deepestRealPathSync } from "../realPath.js";
import { copyNew, HeldBack, leftOutNames } from "../workspace/leftOut.js";
import { heldBetween, isHeldPath } from "../snapshotFiles.js";
import { runRemoteSide, runSide, type LandResult, type SnapshotResult, type SyncScope } from "./syncSide.js";

const execFileAsync = promisify(execFile);

export const SYNC_REF_PREFIX = "refs/codecast/sync";
export const SYNC_BACKUP_PREFIX = "refs/codecast/backup/sync";

export type SyncMode = "two_way" | "from_cloud";

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out).toString("utf8").trim());
      else reject(new Error(`git ${args[0]}: ${Buffer.concat(err).toString("utf8").trim().split("\n").pop() || `exit ${code}`}`));
    });
    child.stdin.end(input ?? "");
  });
}

export interface SyncState {
  /** The tree both sides last agreed on. */
  base?: string;
  /** The last host snapshot brought here: a commit both sides hold, so a transfer carries only what is new. */
  shared?: string;
  /** The host's HEAD the laptop copy last took over: commits made in the copy since are the laptop's own. */
  followed?: string;
  /** Files changed on both sides that hold until a person picks one. */
  conflicts?: string[];
}

export type TickResult =
  | { kind: "idle" }
  | { kind: "synced"; toLaptop: string[]; toHost: string[]; first?: boolean }
  | { kind: "conflict"; paths: string[]; toLaptop: string[]; toHost: string[] }
  | { kind: "retry"; side: "laptop" | "host" }
  | { kind: "local_edit"; files: string[] };

/** The host's half, over ssh in production and a local folder in tests. */
export interface HostSide {
  snapshot: () => Promise<SnapshotResult>;
  land: (sha: string, expectTree: string) => Promise<LandResult>;
  /** Make a host commit reachable here; `have` is a commit both sides already hold, when there is one. */
  fetch: (sha: string, have?: string) => Promise<void>;
  /** Make a laptop commit reachable on the host; `have` as above. */
  send: (sha: string, have?: string) => Promise<void>;
}

export interface TickOptions {
  mode?: SyncMode;
  scope?: SyncScope;
  /** Names the refs that keep this pair's objects alive. */
  name: string;
  /** Whatever the host read, for status (skipped files, head). */
  onHost?: (snap: SnapshotResult) => void;
  onLaptop?: (snap: SnapshotResult) => void;
}

const SNAPSHOT_IDENTITY = { GIT_AUTHOR_NAME: "codecast", GIT_AUTHOR_EMAIL: "codecast@localhost", GIT_COMMITTER_NAME: "codecast", GIT_COMMITTER_EMAIL: "codecast@localhost" };

/** A commit for `tree` on `parent`, dated like the parent so the same tree always makes the same commit. */
async function commitTree(dir: string, tree: string, parent?: string): Promise<string> {
  const date = parent ? await git(dir, ["log", "-1", "--format=%cI", parent]) : "1970-01-01T00:00:00Z";
  return git(dir, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "codecast sync"], { ...SNAPSHOT_IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

const names = async (dir: string, a: string, b: string) => (await git(dir, ["diff", "--name-only", "-z", a, b])).split("\0").filter(Boolean);

/** `tree` with each of `paths` taken from `from` (or removed when `from` lacks it). */
export async function overlayTree(dir: string, tree: string, from: string, paths: string[]): Promise<string> {
  if (!paths.length || tree === from) return paths.length ? from : tree;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-overlay-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
    await git(dir, ["read-tree", tree], env);
    const entries = (await git(dir, ["ls-tree", "-r", "-z", "--full-tree", from, "--", ...paths])).split("\0").filter(Boolean);
    const have = new Set(entries.map((e) => e.slice(e.indexOf("\t") + 1)));
    const removed = paths.filter((p) => !have.has(p));
    if (removed.length) await git(dir, ["update-index", "--force-remove", "-z", "--stdin"], env, removed.join("\0") + "\0");
    if (entries.length) {
      // ls-tree lines are "<mode> blob <sha>\t<path>"; update-index wants "<mode> <sha>\t<path>".
      const info = entries.map((e) => { const [meta, p] = [e.slice(0, e.indexOf("\t")), e.slice(e.indexOf("\t") + 1)]; const [mode, , sha] = meta.split(" "); return `${mode} ${sha}\t${p}`; });
      await git(dir, ["update-index", "--add", "-z", "--index-info"], env, info.join("\0") + "\0");
    }
    return await git(dir, ["write-tree"], env);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** A three-way merge of trees: the merged tree (conflicted files carry markers) and the conflicted paths. */
export async function mergeTrees(dir: string, base: string, laptop: string, host: string): Promise<{ tree: string; conflicts: string[] }> {
  const [b, l, h] = await Promise.all([commitTree(dir, base), commitTree(dir, laptop), commitTree(dir, host)]);
  const { stdout } = await execFileAsync("git", ["-C", dir, "merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", `--merge-base=${b}`, l, h], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 })
    .catch((e: { code?: number; stdout?: string; stderr?: string }) => {
      if (e.code === 1 && e.stdout) return { stdout: e.stdout }; // 1 = conflicts, the tree is still written
      throw new Error(`merge: ${(e.stderr ?? String(e)).trim().split("\n").pop()}`);
    });
  const [tree = "", ...rest] = stdout.split("\0");
  return { tree, conflicts: [...new Set(rest.filter(Boolean))] };
}

/** One tick. Mutates `state` only once a landing has happened. */
export async function syncTick(dir: string, state: SyncState, host: HostSide, opts: TickOptions): Promise<TickResult> {
  const mode = opts.mode ?? "two_way";
  const [h, l] = await Promise.all([
    host.snapshot(),
    runSide<SnapshotResult>({ op: "snapshot", cwd: dir, scope: opts.scope, commit: true, held: true }),
  ]);
  opts.onHost?.(h);
  opts.onLaptop?.(l);
  const keep = async (tree: string) => { await git(dir, ["update-ref", `${SYNC_REF_PREFIX}/${opts.name}-base`, await commitTree(dir, tree)]); state.base = tree; };
  const fetchHost = async () => { await host.fetch(h.sha!, state.shared); state.shared = h.sha; };
  // The commit an unedited copy still has a left out file from. A commit made in the laptop copy, or another branch
  // on the host, takes the two HEADs apart: then the host's HEAD taken over last, else what both descend from.
  const followFrom = async (): Promise<string | undefined> => {
    const ok = (args: string[]) => git(dir, args).then(() => true, () => false);
    if (await ok(["merge-base", "--is-ancestor", l.head, h.head])) return l.head;
    if (state.followed && await ok(["cat-file", "-e", `${state.followed}^{commit}`])) return state.followed;
    return git(dir, ["merge-base", l.head, h.head]).catch(() => undefined);
  };
  // Needs the host's snapshot fetched.
  const landHere = async (sha: string): Promise<string[] | null> => {
    const r = await runSide<LandResult>({ op: "land", cwd: dir, scope: opts.scope, sha, expectTree: l.tree, moveHead: h.head, backupPrefix: SYNC_BACKUP_PREFIX, held: true, followFrom: await followFrom() });
    if (!r.landed) return null;
    state.followed = h.head;
    return r.changed;
  };
  const toLaptop = async (sha: string): Promise<string[] | null> => {
    await fetchHost();
    return landHere(sha);
  };
  const toHost = async (sha: string): Promise<string[] | null> => {
    await host.send(sha, state.shared);
    const r = await host.land(sha, h.tree);
    return r.landed ? r.changed : null;
  };

  // What was agreed on before a file stayed out (an older version, a pattern
  // since removed) still holds it: without it there too, neither side deleted it.
  if (state.base && (h.tree !== state.base || l.tree !== state.base)) {
    const clean = await runSide<{ tree: string; paths: string[] }>({ op: "unheld", cwd: dir, scope: opts.scope, held: true, tree: state.base, paths: state.conflicts });
    if (clean.tree !== state.base) await keep(clean.tree);
    if (state.conflicts) state.conflicts = clean.paths;
  }

  // First tick: the laptop copy was just made from the laptop's HEAD, so the
  // host's folder is the truth.
  if (!state.base) {
    const changed = await toLaptop(h.sha!);
    if (!changed) return { kind: "retry", side: "laptop" };
    await keep(h.tree);
    return { kind: "synced", toLaptop: changed, toHost: [], first: true };
  }

  const hostMoved = h.tree !== state.base;
  const laptopMoved = l.tree !== state.base;
  if (mode === "from_cloud" && laptopMoved) return { kind: "local_edit", files: await names(dir, state.base, l.tree) };
  if (!hostMoved && !laptopMoved) {
    // A commit on the host that changed only a file no tree holds: the laptop's HEAD follows, and the file with it.
    if (h.head !== l.head && h.head !== state.followed && h.committed !== l.committed) {
      await fetchHost();
      const from = await followFrom();
      if (from && (await heldBetween(dir, from, h.head)).length) {
        const changed = await landHere(h.sha!);
        if (!changed) return { kind: "retry", side: "laptop" };
        if (changed.length) return { kind: "synced", toLaptop: changed, toHost: [] };
      }
    }
    return { kind: "idle" };
  }

  if (hostMoved && !laptopMoved) {
    const changed = await toLaptop(h.sha!);
    if (!changed) return { kind: "retry", side: "laptop" };
    await keep(h.tree);
    return { kind: "synced", toLaptop: changed, toHost: [] };
  }
  if (laptopMoved && !hostMoved) {
    // The filtered tree must not carry the laptop HEAD and its excluded blobs.
    await fetchHost();
    const changed = await toHost(await commitTree(dir, l.tree, h.head));
    if (!changed) return { kind: "retry", side: "host" };
    await keep(l.tree);
    return { kind: "synced", toLaptop: [], toHost: changed };
  }

  // Both moved.
  await fetchHost();
  const merged = await mergeTrees(dir, state.base, l.tree, h.tree);
  const conflicts = merged.conflicts;
  const hostTree = await overlayTree(dir, merged.tree, h.tree, conflicts);
  const laptopTree = await overlayTree(dir, merged.tree, l.tree, conflicts);
  const baseTree = await overlayTree(dir, merged.tree, state.base, conflicts);
  let sentToHost: string[] = [];
  if (hostTree !== h.tree) {
    const sha = await commitTree(dir, hostTree, h.head);
    const changed = await toHost(sha);
    if (!changed) return { kind: "retry", side: "host" };
    sentToHost = changed;
  }
  let sentToLaptop: string[] = [];
  if (laptopTree !== l.tree) {
    const sha = await commitTree(dir, laptopTree, h.head);
    const changed = await landHere(sha);
    if (!changed) {
      // The host has the merge; the laptop moved again after it was read.
      // What both now descend from is the laptop as it was read, with the
      // conflicted files as they were before either side changed them.
      if (sentToHost.length) await keep(await overlayTree(dir, l.tree, state.base, conflicts));
      return { kind: "retry", side: "laptop" };
    }
    sentToLaptop = changed;
  }
  await keep(baseTree);
  state.conflicts = conflicts;
  return conflicts.length ? { kind: "conflict", paths: conflicts, toLaptop: sentToLaptop, toHost: sentToHost } : { kind: "synced", toLaptop: sentToLaptop, toHost: sentToHost };
}

/**
 * A person's answer to a conflict: the named files (all of them by default)
 * take one side's version on both sides. The next tick sees both sides agree
 * on them and they flow again.
 */
export async function resolveConflicts(dir: string, state: SyncState, host: HostSide, keep: "laptop" | "cloud", paths?: string[], scope?: SyncScope): Promise<{ resolved: string[] } | { retry: true }> {
  const pick = (paths?.length ? paths : state.conflicts ?? []).filter((p) => state.conflicts?.includes(p));
  if (!pick.length) return { resolved: [] };
  const [h, l] = await Promise.all([host.snapshot(), runSide<SnapshotResult>({ op: "snapshot", cwd: dir, scope, commit: true, held: true })]);
  if (keep === "laptop") {
    const tree = await overlayTree(dir, h.tree, l.tree, pick);
    if (tree !== h.tree) {
      const sha = await commitTree(dir, tree, h.head);
      await host.fetch(h.sha!, state.shared);
      state.shared = h.sha;
      await host.send(sha, state.shared);
      if (!(await host.land(sha, h.tree)).landed) return { retry: true };
    }
  } else {
    await host.fetch(h.sha!, state.shared);
    state.shared = h.sha;
    const tree = await overlayTree(dir, l.tree, h.tree, pick);
    if (tree !== l.tree) {
      const sha = await commitTree(dir, tree, h.head);
      if (!(await runSide<LandResult>({ op: "land", cwd: dir, scope, sha, expectTree: l.tree, held: true })).landed) return { retry: true };
    }
  }
  state.conflicts = (state.conflicts ?? []).filter((p) => !pick.includes(p));
  return { resolved: pick };
}

/** The laptop copy a session syncs into: created detached at the laptop repo's HEAD when missing, and `made` says it was. */
export async function ensureSyncCopy(repoRoot: string, name: string): Promise<{ dir: string; made: boolean }> {
  const dir = path.join(repoRoot, ".codecast", "worktrees", name);
  const made = !fs.existsSync(path.join(dir, ".git"));
  if (made) {
    await git(repoRoot, [...hooklessAdd(repoRoot), "worktree", "add", "--detach", dir, "HEAD"]);
    writeNewTreeStarters(dir, repoRoot);
  }
  return { dir, made };
}

export const ensureSyncWorktree = async (repoRoot: string, name: string): Promise<string> => (await ensureSyncCopy(repoRoot, name)).dir;

/**
 * Give a laptop copy the files the sync leaves out, from the checkout beside
 * it: what the project's setup copy names, of those named like a credential.
 * A file already there is never written over, and a setting on the project's
 * leave-out list is not in the copy. Returns what it copied.
 */
export async function fillSyncCopy(repoRoot: string, dir: string, scope?: SyncScope): Promise<string[]> {
  const root = fs.realpathSync(repoRoot);
  const top = fs.realpathSync(dir);
  const filled: string[] = [];
  const names = leftOutNames(root);
  const candidates = collectCopyFiles(root, copyEntriesOrUsual(root)).filter((rel) => names.length || isHeldPath(rel));
  if (!candidates.length) return [];
  // Use the same scope-aware rule as both sync sides. Files allowed to travel
  // belong to the cloud snapshot, including when they are absent there.
  const { paths: travelling } = await runSide<{ tree: string; paths: string[] }>({
    op: "unheld", cwd: dir, tree: "HEAD", paths: candidates, scope, held: true,
  });
  const included = new Set(travelling);
  for (const rel of candidates.filter((rel) => !included.has(rel))) {
    const dest = path.join(top, rel);
    // A folder that is a link would put the file outside the copy.
    if (!(deepestRealPathSync(path.dirname(dest)) + path.sep).startsWith(top + path.sep)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { copyNew(path.join(root, rel), dest, rel, names); } catch (e) {
      if (e instanceof HeldBack) { console.error(`  ${e.message}`); continue; }
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw e;
    }
    filled.push(rel);
  }
  return filled;
}

/**
 * The objects of `sha` the other side lacks, given `have` it holds, over one
 * ssh stream: exactly the changed blobs and trees (`--objects-edge-aggressive`
 * walks the unchanged ones as known; the plain walk re-sends whole folders),
 * each changed file whole. One bash pipeline, so the OS
 * carries the bytes and pipefail reports any stage's failure.
 */
function pipePack(host: RemoteHost, ssh: string[], localDir: string, remoteCwd: string, sha: string, have: string, dir: "fetch" | "send", ref: string): Promise<true> {
  if (!/^[0-9a-f]{40}$/.test(sha) || !/^[0-9a-f]{40}$/.test(have)) return Promise.reject(new Error("not a commit id"));
  const sshCmd = (remote: string) => sshShell([...ssh, sshDestination(host), remote]);
  // The walk marks the boundary it stopped at with "-<sha>" lines; pack-objects takes only the objects.
  const pack = `git rev-list --objects-edge-aggressive ${sha} ^${have} | grep -v '^-' | git pack-objects --stdout -q`;
  const line = dir === "fetch"
    ? `${sshCmd(`cd ${shq(remoteCwd)} && ${pack}`)} | git -C ${shq(localDir)} index-pack --stdin >/dev/null && git -C ${shq(localDir)} update-ref ${shq(ref)} ${sha}`
    : `cd ${shq(localDir)} && ${pack} | ${sshCmd(`cd ${shq(remoteCwd)} && git index-pack --stdin >/dev/null && git update-ref ${shq(ref)} ${sha}`)}`;
  return new Promise((resolve, reject) => {
    const c = spawn("bash", ["-o", "pipefail", "-c", line], { stdio: ["ignore", "ignore", "pipe"] });
    const err: string[] = [];
    c.stderr!.on("data", (d: Buffer) => err.push(d.toString()));
    c.on("error", reject);
    c.on("close", (code) => code === 0 ? resolve(true) : reject(new Error(err.join("").trim().split("\n").pop() || `pack transfer exited ${code}`)));
  });
}

/** The host's half over its ssh connection. */
export function sshHostSide(host: RemoteHost, remoteCwd: string, name: string, localDir: string, scope?: SyncScope, log?: (line: string) => void): HostSide {
  const fellBack = (what: string) => (e: unknown) => { log?.(`[MIRROR] ${what} fell back to git: ${(e as Error).message ?? e}`); return false; };
  const ssh = sshBase(host);
  const url = `ssh://${sshDestination(host)}${remoteCwd}`;
  const env = { GIT_SSH_COMMAND: sshShell(ssh) };
  const hostRef = `${SYNC_REF_PREFIX}/${name}`;
  const laptopRef = `${SYNC_REF_PREFIX}/${name}-laptop`;
  return {
    snapshot: () => runRemoteSide<SnapshotResult>(host, { op: "snapshot", cwd: remoteCwd, scope, commit: true, ref: hostRef, held: true }),
    land: (sha, expectTree) => runRemoteSide<LandResult>(host, { op: "land", cwd: remoteCwd, scope, sha, expectTree, held: true }),
    fetch: async (sha, have) => {
      if ((await git(localDir, ["cat-file", "-t", sha]).catch(() => "")) === "commit") return;
      // With a commit both hold, one stream carries only the new objects: no
      // history negotiation, which a big repo turns into seconds.
      if (have && await pipePack(host, ssh, localDir, remoteCwd, sha, have, "fetch", hostRef).catch(fellBack("fetch"))) return;
      await git(localDir, ["fetch", "--quiet", "--no-tags", url, `+${hostRef}:${hostRef}`], env);
    },
    send: async (sha, have) => {
      refuseCommitsHolding(localDir, [sha]);
      if (have && await pipePack(host, ssh, localDir, remoteCwd, sha, have, "send", laptopRef).catch(fellBack("send"))) return;
      await git(localDir, [...GIT_PUSH, "--quiet", "--force", "--no-verify", url, `${sha}:${laptopRef}`], env);
    },
  };
}
