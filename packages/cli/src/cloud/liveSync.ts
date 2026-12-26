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
 * An untracked credential file stays on its side. When the other side tracks
 * one of that name, or `base` is from before it stayed, that path is out of
 * the pair: neither side's version is changed, removed or read as an edit.
 *
 * In `from_cloud` mode the laptop copy only watches: an edit made there
 * stops the sync and says where it is, instead of travelling.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, spawn } from "../proc.js";
import { promisify } from "node:util";
import { shq, sshBase, sshDestination, sshShell, type RemoteHost } from "../remote/session-move.js";
import { GIT_PUSH } from "../gitPush.js";
import { refuseCommitsHolding } from "../remote/leaveBehind.js";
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

/** `tree` without `paths`. */
async function withoutPaths(dir: string, tree: string, paths: string[]): Promise<string> {
  return overlayTree(dir, tree, await git(dir, ["mktree"]), paths);
}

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

/** The files of `trees` that a side left on its own machine and does not carry itself. */
async function filesLeft(dir: string, sides: SnapshotResult[], trees: string[]): Promise<string[]> {
  const files = async (tree: string, under: string[]) => (await git(dir, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", "--full-tree", tree, "--", ...under])).split("\0").filter(Boolean);
  const found = new Set<string>();
  for (const side of sides) {
    const left = side.skipped.filter((s) => s.reason === "credential").map((s) => s.path.replace(/\/$/, ""));
    if (!left.length) continue;
    const own = new Set(await files(side.tree, left));
    for (const tree of new Set(trees)) if (tree !== side.tree) for (const f of await files(tree, left)) if (!own.has(f)) found.add(f);
  }
  return [...found];
}

export interface Compared {
  /** Files one side left on its own machine that a tree here holds: each side keeps its own. */
  apart: string[];
  base?: string;
  laptop: string;
  host: string;
}

/** The three trees without the files `filesLeft` finds, which is what a sync compares. Both sides' trees must be reachable here. */
export async function comparedTrees(dir: string, base: string | undefined, laptop: SnapshotResult, host: SnapshotResult): Promise<Compared> {
  const apart = await filesLeft(dir, [laptop, host], [laptop.tree, host.tree, ...(base ? [base] : [])]);
  const without = async (tree: string) => apart.length ? await withoutPaths(dir, tree, apart) : tree;
  return { apart, ...(base ? { base: await without(base) } : {}), laptop: await without(laptop.tree), host: await without(host.tree) };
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
    runSide<SnapshotResult>({ op: "snapshot", cwd: dir, scope: opts.scope, commit: true }),
  ]);
  opts.onHost?.(h);
  opts.onLaptop?.(l);
  const keep = async (tree: string) => { await git(dir, ["update-ref", `${SYNC_REF_PREFIX}/${opts.name}-base`, await commitTree(dir, tree)]); state.base = tree; };
  const fetchHost = async () => { await host.fetch(h.sha!, state.shared); state.shared = h.sha; };
  /** Land `tree`, with the side's own version of every file in `apart`; null when the side moved. `made` is a commit that already holds `tree`. */
  const toLaptop = async (tree: string, apart: string[], made?: SnapshotResult): Promise<string[] | null> => {
    const want = await overlayTree(dir, tree, l.tree, apart);
    const sha = made && want === made.tree ? made.sha! : await commitTree(dir, want, h.head);
    const r = await runSide<LandResult>({ op: "land", cwd: dir, scope: opts.scope, sha, expectTree: l.tree, moveHead: h.head, backupPrefix: SYNC_BACKUP_PREFIX });
    return r.landed ? r.changed : null;
  };
  const toHost = async (tree: string, apart: string[], made?: SnapshotResult): Promise<string[] | null> => {
    const want = await overlayTree(dir, tree, h.tree, apart);
    const sha = made && want === made.tree ? made.sha! : await commitTree(dir, want, h.head);
    await host.send(sha, state.shared);
    const r = await host.land(sha, h.tree);
    return r.landed ? r.changed : null;
  };

  if (state.base && h.tree === state.base && l.tree === state.base) return { kind: "idle" };
  // Only a tree already here can be compared: the host's is, unless it moved or a file was left.
  if (h.tree !== state.base || [h, l].some((s) => s.skipped.some((x) => x.reason === "credential"))) await fetchHost();
  const now = await comparedTrees(dir, state.base, l, h);

  // First tick: the laptop copy was just made from the laptop's HEAD, so the
  // host's folder is the truth.
  if (!now.base) {
    const changed = await toLaptop(now.host, now.apart, h);
    if (!changed) return { kind: "retry", side: "laptop" };
    await keep(now.host);
    return { kind: "synced", toLaptop: changed, toHost: [], first: true };
  }

  const hostMoved = now.host !== now.base;
  const laptopMoved = now.laptop !== now.base;
  if (mode === "from_cloud" && laptopMoved) return { kind: "local_edit", files: await names(dir, now.base, now.laptop) };
  if (!hostMoved && !laptopMoved) {
    if (now.base !== state.base) await keep(now.base);
    state.conflicts = state.conflicts?.filter((p) => !now.apart.includes(p));
    return { kind: "idle" };
  }

  if (hostMoved && !laptopMoved) {
    const changed = await toLaptop(now.host, now.apart, h);
    if (!changed) return { kind: "retry", side: "laptop" };
    await keep(now.host);
    return { kind: "synced", toLaptop: changed, toHost: [] };
  }
  if (laptopMoved && !hostMoved) {
    const changed = await toHost(now.laptop, now.apart, l);
    if (!changed) return { kind: "retry", side: "host" };
    await keep(now.laptop);
    return { kind: "synced", toLaptop: [], toHost: changed };
  }

  // Both moved.
  const merged = await mergeTrees(dir, now.base, now.laptop, now.host);
  const conflicts = merged.conflicts;
  const hostTree = await overlayTree(dir, merged.tree, now.host, conflicts);
  const laptopTree = await overlayTree(dir, merged.tree, now.laptop, conflicts);
  const baseTree = await overlayTree(dir, merged.tree, now.base, conflicts);
  let sentToHost: string[] = [];
  if (hostTree !== now.host) {
    const changed = await toHost(hostTree, now.apart);
    if (!changed) return { kind: "retry", side: "host" };
    sentToHost = changed;
  }
  let sentToLaptop: string[] = [];
  if (laptopTree !== now.laptop) {
    const changed = await toLaptop(laptopTree, now.apart);
    if (!changed) {
      // The host has the merge; the laptop moved again after it was read.
      // What both now descend from is the laptop as it was read, with the
      // conflicted files as they were before either side changed them.
      if (sentToHost.length) await keep(await overlayTree(dir, now.laptop, now.base, conflicts));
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
  const [h, l] = await Promise.all([host.snapshot(), runSide<SnapshotResult>({ op: "snapshot", cwd: dir, scope, commit: true })]);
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
      if (!(await runSide<LandResult>({ op: "land", cwd: dir, scope, sha, expectTree: l.tree })).landed) return { retry: true };
    }
  }
  state.conflicts = (state.conflicts ?? []).filter((p) => !pick.includes(p));
  return { resolved: pick };
}

/** The laptop copy a session syncs into: created detached at the laptop repo's HEAD when missing. */
export async function ensureSyncWorktree(repoRoot: string, name: string): Promise<string> {
  const dir = path.join(repoRoot, ".codecast", "worktrees", name);
  if (!fs.existsSync(path.join(dir, ".git"))) await git(repoRoot, ["worktree", "add", "--detach", dir, "HEAD"]);
  return dir;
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
    snapshot: () => runRemoteSide<SnapshotResult>(host, { op: "snapshot", cwd: remoteCwd, scope, commit: true, ref: hostRef }),
    land: (sha, expectTree) => runRemoteSide<LandResult>(host, { op: "land", cwd: remoteCwd, scope, sha, expectTree }),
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
