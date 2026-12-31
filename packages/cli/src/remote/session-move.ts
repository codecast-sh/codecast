/**
 * Move a Claude Code session between devices (local <-> remote Mac).
 *
 * A session is defined by four things; this module relocates all four:
 *   1. transcript JSONL  — ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl
 *   2. working tree      — the worktree dir (cwd), via rsync over SSH
 *   3. auth              — the CC credential (~/.claude/.credentials.json)
 *   4. (browser/daemon handled separately by the device layer)
 *
 * Worktree-only by design: the bounded, branch-backed state of a worktree is
 * what makes the transfer reliable. Resume on the far side via `claude --resume`.
 *
 * Hard-won correctness notes (validated live on a Scaleway Mac):
 *   - Canonicalize the cwd (resolve symlinks) before building the slug — macOS
 *     /tmp -> /private/tmp, and CC encodes the PHYSICAL path.
 *   - rsync the JSONL into the project DIR (trailing slash), never to the full
 *     filename, or rsync corrupts the dest into a directory.
 *   - The copied access token is short-lived (~1h); CC self-refreshes via the
 *     refreshToken, but copy a FRESH credential at move time.
 */

import { execFileSync, spawn, spawnSync } from "../proc.js";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { credentialHealth, readFleetCredential, readFleetCredentialAsync, readFleetState, readProfileIndex } from "../ccAccounts.js";
import { collectCopyFiles, containedRemotePath, InvalidWorkspaceManifest, copyEntriesOrUsual } from "../workspace/copyFiles.js";
import { laptopHome, trustOnlyBundle, type AgentAuthBundle } from "./agentAuth.js";
import { AGENT_AUTH_RECEIVER } from "./agentAuthReceiver.py.js";
import { agentsFor, claudeFor, copiesTo, hasKeys, homeRefused, KEYS_HELD, KEYS_STAY, keysFor, leftOut, renewalOutcome, withReservation, type RenewalKind } from "./recordsHost.js";
import { CLEAR_KEYS } from "./keysClear.py.js";
import { RENEW_RECEIVER } from "./renewOnly.py.js";
import { deviceId as localDeviceId, deviceLabel } from "./device.js";
import { readLocalConfig } from "../config/readLocalConfig.js";
import { claudeProjectDirName } from "../projectPathResolver.js";
import { FOLDER_EXCLUDED_NAMES, leftBehindInFolder, leftBehindInRepo, reportLeft, SENT_REFS, withoutLeftBehind } from "./leaveBehind.js";
import { CLAUDE_PROJECTS, resolveLocalSession } from "./localSession.js";
import { applySnapshotFastForward, buildSnapshotMessage, CLOUD_SEED_EXCLUDES, createWipSnapshot, isWipSnapshotMessage, remoteSnapshotScript, SNAPSHOT_IDENTITY, snapshotTreeShell } from "../wipSnapshot.js";
import { addHeld, blobHere, heldBackShell, heldElsewhere, heldOnTheWay, retreeShell, treeWithHeldOf, type HeldFile } from "../snapshotFiles.js";
import { defaultConfigDir } from "../config/configDir.js";
import { hostStarters } from "./hostStarters.js";
import { HeldBack, leftOutNames, sendTrimmed, setupExcludes, setupPathsStay } from "../workspace/leftOut.js";
import { sshSocketOption, sshSocketPath } from "./sshSocket.js";
import { readLocalCredential, readLocalCredentialAsync } from "../ccKeychain.js";
import { remapContextPaths } from "../cloud/mirror/transform.js";
import { mirrorUntouchedInCheckoutScript } from "../cloud/mirror/lock.js";
export { cwdFromTranscript, resolveLocalSession, slugToCwd, type LocalSession } from "./localSession.js";
import { GIT_PUSH } from "../gitPush.js";
import { credentialPushScript, replaceFromStdin } from "./credentialPush.js";
import { keptOnHost, onlyThereReason } from "./onlyHere.js";
import { shq } from "../shq.js";
export { shq };
import { SHARED_HOST_PUSH_GUARD, SHARED_HOST_REFUSAL, SHARED_HOST_REFUSED_STATUS } from "./sharedHostGuard.js";
import { parseAgentAuthReceiverOutput, type AgentAuthPushOutcome } from "./agentAuthOutcome.js";
export * from "./agentAuthOutcome.js";

export interface RemoteHost {
  /** SSH host/IP. */
  address: string;
  /** SSH username (Scaleway Apple Silicon: "m1"; EC2 Ubuntu: "ubuntu"). */
  user: string;
  /** Path to the private key. */
  keyPath: string;
  /** Base dir on the remote under which worktrees are placed. */
  remoteBaseDir: string; // e.g. /Users/m1/work or /home/ubuntu/work
  /** The user's home on the remote. Defaults to the macOS layout for the
   * original Scaleway hosts; Linux hosts must say /home/<user>. */
  homeDir?: string;
  proxyCommand?: string;
  logins?: import("./agentAuth.js").HostLogins; // which of this laptop's logins travel here (the registry's); missing = every login
  /** The machine's reservation and whether it was ever read (the registry's); recordsHost.ts copiesTo reads them. */
  reservedFor?: string;
  alsoForCi?: string;
  reservationKnown?: boolean;
  /** Set by toRemoteHost alone: this host is in the registry, also when the registry can no longer be read or has another address for it. */
  fromRegistry?: boolean;
}

/** Where ~ is on the remote — the macOS default unless the host says otherwise. */
export function remoteHome(host: RemoteHost): string {
  return host.homeDir ?? `/Users/${host.user}`;
}

/** `p` is the home folder `home` itself (a session run there holds no project of its own). */
export function isHomeFolder(p: string, home: string): boolean {
  const trim = (x: string) => x.replace(/\/+$/, "");
  return trim(p) === trim(home);
}

/**
 * Why a pull leaves the working tree where it is because one end is a home
 * folder (null when neither is). A home folder is the whole machine's files,
 * not the session's, so copying one over the other is never right.
 */
export function homeFolderKept(move: { remoteCwd: string; localCwd: string }, homes: { remote: string; local: string }): string | null {
  return isHomeFolder(move.remoteCwd, homes.remote) || isHomeFolder(move.localCwd, homes.local) ? "a home folder's files stay on their machine" : null;
}

// --------------------------------------------------------------------------
// SSH / rsync primitives
// --------------------------------------------------------------------------

export const sshIdentity = (host: Pick<RemoteHost, "keyPath" | "proxyCommand">): string[] => [
  "-i", host.keyPath,
  ...(host.proxyCommand ? ["-o", `ProxyCommand=${host.proxyCommand}`, "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null"] : []),
];
export const sshDestination = (host: Pick<RemoteHost, "user" | "address">): string => `${host.user}@${host.address}`;
export const sshControlPath = (host: Pick<RemoteHost, "user" | "address">): string => sshSocketPath("ssh", host);
export const shellWord = (a: string): string => (/^[\w@%+=:,./-]+$/.test(a) ? a : shq(a));
export const sshShell = (argv: string[]): string => `ssh ${argv.map(shellWord).join(" ")}`;
/** The ssh command line a person or a script runs to reach a host, quoted for a shell. */
export const sshCommandTo = (host: Pick<RemoteHost, "user" | "address" | "keyPath" | "proxyCommand">): string =>
  sshShell([...sshIdentity(host), "-o", "StrictHostKeyChecking=accept-new", sshDestination(host)]);
const rsyncShell = (host: RemoteHost): string => sshShell(sshBase(host));
export function sshBase(host: RemoteHost): string[] {
  // Keepalives make a dead connection an ERROR instead of a forever-hang: on a lossy mobile network a post-push ssh sat
  // for 12 minutes mid-connection (execFileSync has no timeout here — a transfer's legitimate duration is unbounded, so
  // the connection's own liveness check is the right guard). The control socket reuses the authenticated connection
  // ensureUp parked (same path formula), so each transfer command skips the handshake dice on networks where one
  // handshake was measured at 36 seconds.
  return [
    ...sshIdentity(host),
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=20",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=4",
    "-o", "ControlMaster=auto",
    "-o", sshSocketOption(sshControlPath(host)),
    "-o", "ControlPersist=120",
  ];
}
/**
 * Run `command` on the host and return its stdout. `quiet` keeps the remote stderr rather than print it (a report over
 * several hosts must not interleave their warnings), and a failure throws its last line, which names the cause, instead
 * of the whole ssh command line. `long` sends the command on stdin: Linux takes no argument over 128 KB.
 */
export function ssh(host: RemoteHost, command: string, timeoutMs?: number, opts: { quiet?: boolean; long?: boolean } = {}): string {
  try {
    return execFileSync("ssh", [...sshBase(host), sshDestination(host), opts.long ? "sh" : command], {
      encoding: "utf-8",
      // Hand the child the environment we hold now: bun otherwise resolves the binary against the PATH it snapshotted
      // at startup, so a PATH set after launch (a test's stand-in ssh, a tool added to the path) is not seen.
      env: process.env,
      maxBuffer: 64 * 1024 * 1024,
      ...(opts.long ? { input: `{ ${command}\n} </dev/null\n` } : {}),
      ...(opts.quiet ? { stdio: ["ignore", "pipe", "pipe"] as const } : {}),
      ...(timeoutMs ? { timeout: timeoutMs } : {}),
    });
  } catch (err) {
    if (!opts.quiet) throw err;
    const e = err as { stderr?: string | Buffer; signal?: string; message?: string };
    const last = String(e.stderr ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop();
    throw new Error(e.signal === "SIGTERM" && timeoutMs ? `no answer in ${Math.round(timeoutMs / 1000)}s` : last ?? e.message ?? "ssh failed");
  }
}
// `.git` under any case: a Mac opens `.GIT` as `.git`, and git there runs what its config names.
/** What no snapshot of a move carries, on either side: under a leave-out list the setup files too, which go trimmed. */
const moveExcludes = (root: string) => [...CLOUD_SEED_EXCLUDES, ...setupExcludes(root)];
const FOLDER_EXCLUDES = [...FOLDER_EXCLUDED_NAMES, ".[gG][iI][tT]"].flatMap((p) => ["--exclude", p]);
/**
 * What git ignores under `dir`, as anchored rsync patterns (empty outside a
 * repository). A folder moved as files that sits in a repository with no
 * commit yet still has ignore rules, and they mean what they mean for a
 * checkout with commits: caches and media stay on the machine that made them.
 * An excluded path neither crosses nor is deleted by --delete, so the same
 * list on the way home keeps this machine's copies.
 */
export function gitIgnoredPatterns(dir: string): string[] {
  const r = gitSafe(dir, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
  if (!r.ok) return [];
  return r.out.split("\0").filter(Boolean).map(anchoredPattern);
}
const anchoredPattern = (rel: string) => `/${rel.replace(/[[*?\\]/g, "\\$&")}`;
/**
 * Runs rsync over a folder with `FOLDER_EXCLUDES`, what git ignores under
 * `localDir`, and the credential files a move leaves behind. `keep` adds files
 * an earlier move left here, so the way home never deletes them.
 */
function rsyncFolder(localDir: string, flags: string[], from: string, to: string, keep: string[] = []) {
  const real = fs.existsSync(localDir) ? fs.realpathSync(localDir) : localDir;
  const left = [...leftBehindInFolder(localDir), ...keep].map((f) => path.relative(real, f)).filter((f) => !f.startsWith(".."));
  const ignored = [...gitIgnoredPatterns(localDir), ...[...left, ...setupPathsStay(real)].map(anchoredPattern)];
  const dir = ignored.length ? fs.mkdtempSync(path.join(os.tmpdir(), "cast-move-exclude-")) : null;
  try {
    const exclude = dir ? [`--exclude-from=${path.join(dir, "exclude")}`] : [];
    if (dir) fs.writeFileSync(path.join(dir, "exclude"), ignored.join("\n") + "\n");
    execFileSync("rsync", [...flags, ...FOLDER_EXCLUDES, ...exclude, from, to], { stdio: "pipe", maxBuffer: 64 * 1024 * 1024 });
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}
function rsyncUp(host: RemoteHost, localDir: string, remoteDir: string) {
  rsyncFolder(localDir, ["-az", "--update", "-e", rsyncShell(host)],
    `${localDir.replace(/\/?$/, "/")}`, `${sshDestination(host)}:${remoteDir.replace(/\/?$/, "/")}`);
}
function rsyncDown(host: RemoteHost, remoteDir: string, localDir: string, opts: { delete?: boolean; keep?: string[] } = {}) {
  rsyncFolder(localDir, ["-az", ...(opts.delete ? ["--delete"] : []), "-e", rsyncShell(host)],
    `${sshDestination(host)}:${remoteDir.replace(/\/?$/, "/")}`, `${localDir.replace(/\/?$/, "/")}`, opts.keep);
}
/** Copy ONE file into a remote directory (trailing-slash target avoids dir corruption). */
function rsyncFileInto(host: RemoteHost, localFile: string, remoteDir: string) {
  ssh(host, `mkdir -p ${shq(remoteDir)}`);
  execFileSync("rsync", ["-az", "-e", rsyncShell(host), localFile, `${sshDestination(host)}:${remoteDir.replace(/\/?$/, "/")}`], { stdio: "pipe" });
}

function rsyncFileDownInto(host: RemoteHost, remoteFile: string, localDir: string) {
  fs.mkdirSync(localDir, { recursive: true });
  execFileSync("rsync", ["-az", "-e", rsyncShell(host), `${sshDestination(host)}:${remoteFile}`, `${localDir.replace(/\/?$/, "/")}`], { stdio: "pipe" });
}

// --------------------------------------------------------------------------
// Git-over-SSH transport
// --------------------------------------------------------------------------

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) }).trim();
}

function gitSafe(cwd: string, args: string[]): { ok: boolean; out: string } {
  try { return { ok: true, out: git(cwd, args) }; }
  catch (e) { return { ok: false, out: (e as { stderr?: Buffer }).stderr?.toString() ?? String(e) }; }
}

/** Branch checked out in a worktree. */
export function currentBranch(cwd: string): string {
  return git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

/**
 * True if the cwd is a git worktree with a commit, the thing git transport
 * moves (its snapshots are commits on HEAD). A repository with no commit yet
 * moves as a folder.
 */
export function isWorktree(cwd: string): boolean {
  return gitSafe(cwd, ["rev-parse", "--is-inside-work-tree"]).out === "true" && gitSafe(cwd, ["rev-parse", "--verify", "-q", "HEAD"]).ok;
}

/** SSH url for git push to a path on the remote. */
export function gitSshUrl(host: RemoteHost, remotePath: string): string {
  // GIT_SSH_COMMAND carries the key/options; the url is plain user@host:path.
  return `${sshDestination(host)}:${remotePath}`;
}

export function gitEnv(host: RemoteHost): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_SSH_COMMAND: sshShell([...sshIdentity(host), "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=20"]),
  };
}

/** Does the remote already have a git repo at remotePath? */
function remoteRepoExists(host: RemoteHost, remotePath: string): boolean {
  try {
    const out = ssh(host, `test -d ${shq(remotePath)}/.git && echo yes || echo no`).trim();
    return out === "yes";
  } catch { return false; }
}

/**
 * Bootstrap a remote clone when absent. In production the Mac would clone from
 * the repo's origin (fast, full history); for environments without remote
 * access we ship a bundle over SSH. The remote clone is configured with
 * receive.denyCurrentBranch=updateInstead so subsequent branch pushes update
 * its working tree in place.
 */
export function ensureRemoteRepo(host: RemoteHost, localCwd: string, remotePath: string, seedFrom?: string): boolean {
  if (remoteRepoExists(host, remotePath)) {
    ssh(host, `cd ${shq(remotePath)} && git config receive.denyCurrentBranch updateInstead`);
    repairRemoteOrigin(host, localCwd, remotePath);
    return false;
  }
  // A linked worktree of a repository the host already has a checkout of: a
  // local clone shares its objects, so only the session's snapshot crosses
  // the network.
  if (seedFrom && remoteRepoExists(host, seedFrom)) {
    ssh(host, `${cloneInto(seedFrom, remotePath)} && cd ${shq(remotePath)} && git config receive.denyCurrentBranch updateInstead`);
    repairRemoteOrigin(host, localCwd, remotePath);
    return true;
  }
  // Bundle every branch and tag; scp; clone on the remote. Both ends keep it in a folder only their own user can enter.
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-bundle-"));
  const bundle = path.join(localDir, `codecast-bundle-${Date.now()}.bundle`);
  git(localCwd, ["bundle", "create", bundle, ...SENT_REFS]);
  const remoteDir = ssh(host, "mktemp -d").trim();
  const remoteBundle = `${remoteDir}/${path.basename(bundle)}`;
  execFileSync("scp", [...sshBase(host), bundle, `${sshDestination(host)}:${remoteBundle}`], { stdio: "pipe" });
  // No repo-local identity: the host's ~/.gitconfig carries the mirrored
  // laptop identity or the global codecast placeholder (cloud/hostGit.ts,
  // run by pushSession before this), and a repo-local one would shadow it.
  ssh(host,
    `${cloneInto(remoteBundle, remotePath)} && ` +
    `cd ${shq(remotePath)} && git config receive.denyCurrentBranch updateInstead && rm -rf ${shq(remoteDir)}`,
  );
  fs.rmSync(localDir, { recursive: true, force: true });
  repairRemoteOrigin(host, localCwd, remotePath);
  return true;
}

/**
 * Shell that clones `src` into `dest`. A folder already there becomes the
 * checkout rather than being replaced: the host's path mirrors this machine's,
 * so it can already hold files (ones the config mirror placed where the agent
 * config names them). Git's files land over them and the rest stay.
 */
export function cloneInto(src: string, dest: string): string {
  const d = shq(dest);
  return `mkdir -p ${d} && if [ -z "$(ls -A ${d})" ]; then git clone -q ${shq(src)} ${d}; ` +
    `else t=$(mktemp -d ${shq(`${dest}.clone-`)}XXXXXX) && git clone -q --no-checkout ${shq(src)} "$t" && mv "$t/.git" ${d}/.git && rmdir "$t" && git -C ${d} reset -q --hard; fi`;
}

/**
 * Point the remote clone's origin at the repo's REAL remote, never at the
 * transport that happened to deliver the bits.
 *
 * A bundle-cloned repo is born with origin = /tmp/<bundle file>, which macOS
 * deletes within days. From then on the machine's origin/main is a frozen
 * fiction: ancestry checks pass against stale history, `git status` reports
 * hundreds of phantom "ahead" commits, and the wip-snapshot push loop reads the
 * dead path as a permanent failure and retires the session's work sync. (All
 * three happened on m1 — the 2026-08-02 "283-commit fork" that wasn't.)
 *
 * The transfer itself never depends on origin — moves push branch-to-branch
 * over SSH — so origin's only job is to be the durable rendezvous. Set it to
 * what the SOURCE repo calls origin whenever the remote's is missing or points
 * at a local path that no longer exists there. A remote origin that is a real
 * URL is left alone: the machine may have its own credential-appropriate form
 * (SSH vs HTTPS) for the same repo.
 */
function repairRemoteOrigin(host: RemoteHost, localCwd: string, remotePath: string): void {
  let canonical: string;
  try {
    canonical = git(localCwd, ["remote", "get-url", "origin"]).trim();
  } catch {
    return; // Local repo has no origin — nothing canonical to teach the remote.
  }
  if (!canonical || canonical.startsWith("/") || canonical.startsWith("file://")) return;
  try {
    const current = ssh(host, `cd ${shq(remotePath)} && git remote get-url origin 2>/dev/null || true`).trim();
    const isDeadLocalPath = current.startsWith("/") || current.startsWith("file://");
    if (current === canonical || (current && !isDeadLocalPath)) return;
    ssh(host,
      `cd ${shq(remotePath)} && (git remote set-url origin ${shq(canonical)} 2>/dev/null || git remote add origin ${shq(canonical)})`,
    );
  } catch {
    // Best-effort: a move that worked must not fail because origin repair didn't.
  }
}

/**
 * Bring this folder's work into the host's checkout of the repository, which
 * is shared the way this folder is: other sessions may be working in it, and
 * their uncommitted edits must survive. So the work arrives as a CHANGE, never
 * as a replacement tree, the mirror image of the way home
 * (applySnapshotFastForward):
 *
 *  - The change is everything this folder did since the host last took its
 *    work: the snapshot LANDED_REF names to this folder's snapshot now
 *    (createWipSnapshot: a dangling commit through a temp index, so this
 *    folder's branch, index and tree stay exactly as they were).
 *  - It is merged three-way, here (git merge-tree), with the host's working
 *    tree as it is now. Edits to the same lines on both sides refuse the move,
 *    naming the files; nothing on the host changes.
 *  - The host applies the merged tree in one read-tree that refuses any file a
 *    host session changed in the meantime (the move then starts over), steps
 *    its branch to the newer of the two heads, and leaves the work uncommitted,
 *    so `git status` there reads like a shared folder here.
 *
 * Returns the branch and the commit the host now matches: the merged tree,
 * parented on the head the host's branch is at, as a wip snapshot
 * (verifyRemoteSync unfolds it; the way home starts from it).
 *
 * Must never run against a main checkout a shared cloud session holds on a
 * branch of its own. The callers check (cast remote move's fetchRootOccupant
 * pre-flight; devices.performMoveSessionToDevice authoritatively).
 */
export const LANDED_REF = "refs/codecast/landed";
/** Where a move parks this folder's snapshot, and then the merged commit, for the host to read. */
const INCOMING_REF = "refs/codecast/incoming";
/** The rules a host keeps in a checkout's exclude list: where its workspaces and worktrees live inside the checkout. */
export const HOST_EXCLUDES = ["/.codecast/workspaces/", "/.codecast/worktrees/"];
/** Where the host parks a snapshot of its own tree for the laptop to merge against. */
const HOST_TREE_REF = "refs/codecast/host-tree";

export async function gitPushWorktree(
  host: RemoteHost,
  localRoot: string,
  remotePath: string,
  seedFrom?: string,
): Promise<{ branch: string; head: string; cloned: boolean }> {
  const branch = currentBranch(localRoot);
  const snap = await createWipSnapshot(localRoot, { exclude: moveExcludes(localRoot) });
  if (!snap) throw new Error(`${localRoot} has no commit to move`);
  const cloned = ensureRemoteRepo(host, localRoot, remotePath, seedFrom);
  // The repo's own ignore list (.git/info/exclude) is not something a push
  // carries; without it the host snapshots files this folder never would, and
  // bringing the session home then trips over them. The host's own rules for
  // the folders its workspaces and worktrees live in are kept on top.
  const exclude = git(localRoot, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
  if (fs.existsSync(exclude)) rsyncFileInto(host, exclude, `${remotePath}/.git/info`);
  ssh(host, `cd ${shq(remotePath)} && f=$(git rev-parse --git-path info/exclude) && mkdir -p "$(dirname "$f")" && for r in ${HOST_EXCLUDES.map(shq).join(" ")}; do grep -qxF "$r" "$f" 2>/dev/null || echo "$r" >> "$f"; done`);
  const url = gitSshUrl(host, remotePath);
  const push = (sha: string) => execFileSync("git", ["-C", localRoot, ...GIT_PUSH, "--force", url, `${sha}:${INCOMING_REF}`], { env: gitEnv(host), stdio: "pipe", encoding: "utf-8" });
  push(snap.sha);
  // A host session that writes a file the merge also changes, between the
  // host's snapshot and the apply, refuses the apply; the next attempt merges
  // against the tree as it is then.
  for (let attempt = 1; ; attempt++) {
    const landing = await planLanding(host, localRoot, remotePath, url, branch, snap.sha);
    if (landing.commit !== snap.sha) push(landing.commit);
    try {
      ssh(host, landing.apply, undefined, { long: true });
      markSynced(localRoot, host, remotePath, landing.commit);
      return { branch, head: landing.commit, cloned };
    } catch (e) {
      if (attempt >= 3) throw new Error(`the host checkout ${remotePath} kept changing under the move: ${((e as { stderr?: string }).stderr ?? String(e)).trim().slice(0, 300)}`);
    }
  }
}

/** Prefixes each value a host script reports, so a login banner or a chatty command cannot be read as one. */
const HOST_FACT_MARK = "@cast-fact:";

/**
 * The `name=value` facts a host script printed with HOST_FACT_MARK, by name.
 * Values are read by name rather than by line position, and an absent ref is
 * an empty value rather than a sentinel the shell prints: zsh, the login shell
 * of a macOS host, prints `echo -` as an empty line, which once made every
 * first move into a Mac host's checkout ask for a ref the host did not have.
 */
export function parseHostFacts<K extends string>(out: string, keys: readonly K[]): Record<K, string> {
  const found = new Map<string, string>();
  for (const line of out.split("\n")) {
    const at = line.indexOf(HOST_FACT_MARK);
    if (at < 0) continue;
    const pair = line.slice(at + HOST_FACT_MARK.length);
    const eq = pair.indexOf("=");
    if (eq > 0) found.set(pair.slice(0, eq), pair.slice(eq + 1).trim());
  }
  const missing = keys.filter((k) => !found.has(k));
  if (missing.length) throw new Error(`the host did not report ${missing.join(", ")}: ${out.trim().slice(-300)}`);
  return Object.fromEntries(keys.map((k) => [k, found.get(k)!])) as Record<K, string>;
}

/** Shell that prints one fact parseHostFacts reads: `key` and the output of `expr` (empty when it fails). */
export function hostFactLine(key: string, expr: string): string {
  return `printf '${HOST_FACT_MARK}%s=%s\\n' ${shq(key)} "$( { ${expr}; } 2>/dev/null | head -1)"`;
}

/**
 * Whether this folder's work would land in the host's checkout now, without
 * landing it: the same plan a move makes (planLanding), stopped before the
 * apply. Records only the host's own snapshot ref. `hostHas` false means the
 * host has no checkout yet and a move would clone one.
 */
export async function rehearseLanding(host: RemoteHost, localRoot: string, remotePath: string): Promise<{ hostHas: boolean; error: string | null }> {
  if (!remoteRepoExists(host, remotePath)) return { hostHas: false, error: null };
  const snap = await createWipSnapshot(localRoot, { exclude: moveExcludes(localRoot) });
  if (!snap) return { hostHas: true, error: `${localRoot} has no commit to move` };
  try {
    await planLanding(host, localRoot, remotePath, gitSshUrl(host, remotePath), currentBranch(localRoot), snap.sha);
    return { hostHas: true, error: null };
  } catch (e) {
    return { hostHas: true, error: ((e as { stderr?: string }).stderr || (e instanceof Error ? e.message : String(e))).trim().slice(0, 400) };
  }
}

const LANDING_FACTS = ["snap", "branch", "tip", "landed"] as const;

/** Shell that snapshots the host checkout and reports what a landing plans from: its snapshot, branch, this branch's tip and the last landing (empty when absent). */
export function landingFactsScript(remotePath: string, branch: string, exclude = CLOUD_SEED_EXCLUDES): string {
  const fact = (k: string) => `${HOST_FACT_MARK}${k}=%s\\n`;
  return [
    `snap=$(${remoteSnapshotScript({ cwd: remotePath, ref: HOST_TREE_REF, exclude })})`,
    `cd ${shq(remotePath)}`,
    `printf '${LANDING_FACTS.map(fact).join("")}' "$snap" "$(git rev-parse --abbrev-ref HEAD)" "$(git rev-parse -q --verify ${shq(`refs/heads/${branch}`)})" "$(git rev-parse -q --verify ${LANDED_REF})"`,
  ].join(" && ");
}

/** The host's side of a landing, read and merged here; `apply` is the script that lands it there. */
async function planLanding(host: RemoteHost, localRoot: string, remotePath: string, url: string, branch: string, sent: string): Promise<{ commit: string; apply: string }> {
  const q = shq(remotePath);
  const facts = parseHostFacts(ssh(host, landingFactsScript(remotePath, branch, moveExcludes(localRoot))), LANDING_FACTS);
  const hostSnap = facts.snap, hostBranch = facts.branch;
  const branchTip = facts.tip || "-", landed = facts.landed || "-";
  if (!hostSnap) throw new Error(`could not snapshot the host checkout ${remotePath}`);
  const refs = [HOST_TREE_REF, ...(landed !== "-" ? [LANDED_REF] : []), ...(branchTip !== "-" ? [`refs/heads/${branch}`] : [])];
  execFileSync("git", ["-C", localRoot, "fetch", "-q", "--no-write-fetch-head", url, ...refs], { env: gitEnv(host), stdio: "pipe" });

  const tree = (c: string) => git(localRoot, ["rev-parse", `${c}^{tree}`]);
  const isAncestor = (a: string, b: string) => gitSafe(localRoot, ["merge-base", "--is-ancestor", a, b]).ok;
  const hostHead = git(localRoot, ["rev-parse", `${hostSnap}^`]);
  const local = git(localRoot, ["rev-parse", `${sent}^`]);
  const hostDirty = tree(hostSnap) !== tree(hostHead);
  const sameBranch = hostBranch === branch;
  if (!sameBranch && hostDirty) {
    throw new Error(`the host checkout ${remotePath} is on ${hostBranch} with uncommitted work, and this session is on ${branch}; nothing was moved`);
  }
  // The commit the host's checkout starts from for this branch: where it is,
  // or (clean, on another branch) where its copy of this branch is.
  const start = sameBranch ? hostHead : branchTip !== "-" ? branchTip : local;
  const head = isAncestor(start, local) ? local : isAncestor(local, start) ? start : null;
  if (!head) throw new Error(`${branch} has commits on the host that this folder lacks and the other way round; nothing was moved`);
  const ours = sameBranch && hostDirty ? hostSnap : start;
  const held = await heldOnTheWay(localRoot, { at: hostHead, start, head }, (sh) => ssh(host, `cd ${q} && {\n${sh}\n}`, undefined, { long: true }));
  if (held.switching.length) throw new Error(`the host checkout ${remotePath} is on ${hostBranch} with its own ${held.switching.join(", ")}, and this session is on ${branch}; nothing was moved`);
  const common = gitSafe(localRoot, ["merge-base", start, local]);
  const base = sameBranch && landed !== "-" ? landed : common.ok && common.out ? common.out : start;

  const date = git(localRoot, ["log", "-1", "--format=%cI", head]);
  const commitOf = (t: string) => git(localRoot, ["commit-tree", t, "-p", head, "-m", buildSnapshotMessage({ branch })], { ...SNAPSHOT_IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  // Held files (snapshotFiles.ts) land as the new head has them: one that only an earlier landing carried is not one this folder deleted.
  const [from, mine, theirs] = await Promise.all([base, ours, sent].map(async (c) => {
    const t = await treeWithHeldOf(localRoot, c, head);
    return t === tree(c) ? c : commitOf(t);
  }));
  const merge = spawnSync("git", ["-C", localRoot, "merge-tree", "--write-tree", "--name-only", "--no-messages", `--merge-base=${from}`, mine!, theirs!], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  const [merged, ...conflicts] = (merge.stdout ?? "").trim().split("\n").filter(Boolean);
  if (merge.status === 1 || (merge.status === 0 && held.clash.length)) {
    const files = [...new Set([...held.clash, ...(merge.status === 1 ? conflicts : [])])];
    throw new Error(`this folder and the host checkout ${remotePath} both changed ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}; nothing was moved`);
  }
  if (merge.status !== 0 || !merged) throw new Error(`could not merge with the host checkout: ${(merge.stderr ?? "").trim().slice(0, 300)}`);
  const commit = merged === tree(sent) && head === local ? sent : commitOf(merged);

  // On another branch the host first checks out `start`, which can hold a file the merged tree does not.
  const kept = (sameBranch ? [merged] : [tree(start), merged]).map((to) => keptOnHost([...sshBase(host), sshDestination(host)], localRoot, remotePath, tree(hostSnap), to, merged)).find(Boolean);
  if (kept) throw new Error(onlyThereReason(kept, `the host, in ${remotePath}`));
  const apply = [
    `cd ${q}`,
    `[ "$(git rev-parse HEAD)" = ${shq(hostHead)} ]`,
    ...(sameBranch ? [] : [`git checkout -q -B ${shq(branch)} ${shq(start)}`]),
    retreeShell(tree(ours), merged, held.done),
    `git reset -q ${shq(head)}`,
    `git update-ref ${LANDED_REF} ${shq(sent)}`,
  ].join(" && ");
  return { commit, apply };
}

/** The held files (snapshotFiles.ts) of a host checkout, which no snapshot brings home: those that differ here, and those that do not. */
function heldOnHost(host: RemoteHost, localRoot: string, remotePath: string) {
  const mark = `${HOST_FACT_MARK}held=`;
  return heldElsewhere(localRoot, ssh(host, `cd ${shq(remotePath)} && ${heldBackShell(mark, moveExcludes(localRoot))}`), mark);
}

/**
 * After a session's work came home, put the host checkout back to its own
 * HEAD when what is left there is only a copy of what this folder now has, so
 * the checkout is clean for whoever comes next (a shared cloud session needs
 * it clean). The caller has already found nobody else working there. Every
 * file the host changed must hold the same bytes here, or be gone in both;
 * and a file a host process touched since the way home's snapshot refuses the
 * reset. Returns why the checkout was kept, or null when it is clean now.
 */
export function clearHostLeftovers(host: RemoteHost, localRoot: string, remoteRoot: string): string | null {
  const snap = gitSafe(localRoot, ["rev-parse", "--verify", "-q", remoteBackRef(currentBranch(localRoot))]);
  if (!snap.ok) return "no snapshot of the host to compare with";
  const hostHead = git(localRoot, ["rev-parse", `${snap.out}^`]);
  let held: HeldFile[];
  try {
    const { differ, same } = heldOnHost(host, localRoot, remoteRoot);
    if (differ.length) return `${differ.join(", ")} on the host did not come home`;
    held = same;
  } catch { return "the host did not say which files stayed there"; }
  const changed = git(localRoot, ["diff", "--name-only", "-z", hostHead, snap.out]).split("\0").filter(Boolean);
  if (!changed.length && !held.length) return null;
  for (const rel of changed) {
    const there = gitSafe(localRoot, ["rev-parse", "--verify", "-q", `${snap.out}:${rel}`]);
    if ((there.ok ? there.out : null) !== blobHere(localRoot, rel)) return `${rel} on the host differs from this folder`;
  }
  try {
    const [from, to] = [snap.out, hostHead].map((c) => git(localRoot, ["rev-parse", `${c}^{tree}`])) as [string, string];
    const kept = keptOnHost([...sshBase(host), sshDestination(host)], localRoot, remoteRoot, from, to);
    if (kept) return `${kept} is only on the host, and clearing its checkout would replace it`;
    ssh(host, `cd ${shq(remoteRoot)} && [ "$(git rev-parse HEAD)" = ${shq(hostHead)} ] && ${retreeShell(from, to, held)} && git reset -q`, undefined, { long: true });
    return null;
  } catch {
    return "the host checkout changed after its work came home";
  }
}

/**
 * The last state this folder and one host checkout agreed on: the commit a
 * landing left the host at, or the host snapshot that last came home. Sessions
 * sharing a host checkout each come home on their own, and the host checkout's
 * work comes home only once: the next one brings what the host changed since,
 * not the whole checkout again from a start it recorded when it left (a batch
 * of 14 sessions from one shared cloud checkout rewrote the same conflict
 * markers here after the first one had resolved them, 2026-11-18).
 */
export function syncedRef(host: Pick<RemoteHost, "user" | "address">, remotePath: string): string {
  return `refs/codecast/synced/${createHash("sha256").update(`${host.user}@${host.address}:${remotePath}`).digest("hex").slice(0, 16)}`;
}

function markSynced(localRoot: string, host: RemoteHost, remotePath: string, commit: string): void {
  gitSafe(localRoot, ["update-ref", syncedRef(host, remotePath), commit]);
}

/** Ref the remote parks its snapshot on for us to fetch. Per-branch so two sessions coming back from it can't tread on each other. */
function remoteBackRef(branch: string): string {
  return `refs/codecast/back/${branch}`;
}

/**
 * Pull the remote's work back (fast-forward only; never drops local commits).
 *
 * The remote used to `git add -A && git commit` its uncommitted work onto its
 * branch, which we then fast-forwarded into — so bringing a session home left a
 * "codecast-remote: wip snapshot" commit on YOUR branch and turned the agent's
 * uncommitted work into a commit you never made (ct-39063). Now the remote builds
 * a dangling snapshot instead (same recipe as createWipSnapshot, in shell, since
 * the remote runs its own codecast version and can't call ours), and we replay it
 * here as uncommitted work on top of its real commits.
 *
 * Any local tree state is backed up to a ref before it's overwritten — see
 * applySnapshotFastForward.
 */
export async function gitPullWorktree(
  host: RemoteHost,
  localCwd: string,
  remotePath: string,
  start?: string,
): Promise<{ ff: boolean; reason?: string; appliedWork?: boolean; conflicts?: string[] }> {
  const branch = currentBranch(localCwd);
  const ref = remoteBackRef(branch);
  let skip: string[] = [];
  try {
    skip = ssh(host, `python3 -c ${shq(mirrorUntouchedInCheckoutScript())} ${shq(remotePath)} 2>/dev/null || true`).split("\n").filter(Boolean);
  } catch { /* no stamp read: every change comes home */ }
  try {
    ssh(host, remoteSnapshotScript({ cwd: remotePath, ref, exclude: moveExcludes(localCwd) }));
  } catch (e) {
    const err = e as { stderr?: Buffer; message?: string };
    return { ff: false, reason: `could not snapshot the remote worktree: ${(err.stderr?.toString() || err.message || String(e)).slice(0, 200)}` };
  }
  try {
    execFileSync("git", ["-C", localCwd, "fetch", "--force", gitSshUrl(host, remotePath), `${ref}:${ref}`],
      { env: gitEnv(host), stdio: "pipe" });
  } catch (e) {
    const err = e as { stderr?: Buffer; message?: string };
    return { ff: false, reason: `could not fetch the remote snapshot: ${(err.stderr?.toString() || err.message || String(e)).slice(0, 200)}` };
  }
  try {
    const { differ } = heldOnHost(host, localCwd, remotePath);
    if (differ.length) console.error(`  left on the host, named like credentials: ${differ.join(", ")}`);
  } catch { console.error("  the host did not say which files named like credentials stayed there"); }
  const synced = gitSafe(localCwd, ["rev-parse", "--verify", "-q", `${syncedRef(host, remotePath)}^{commit}`]);
  const applied = await applySnapshotFastForward(localCwd, ref, { start: synced.ok && synced.out ? synced.out : start, skip });
  if (!applied.ok) return { ff: false, reason: applied.reason };
  if (applied.kept.length) console.error(`  changed on the host, kept as they are here: ${applied.kept.join(", ")}`);
  markSynced(localCwd, host, remotePath, git(localCwd, ["rev-parse", ref]));
  return { ff: true, appliedWork: applied.appliedWork, conflicts: applied.conflicts };
}

// --------------------------------------------------------------------------
// Auth: copy a FRESH credential to the remote
// --------------------------------------------------------------------------

/** ssh argv that writes stdin to the remote's credential file. */
function credentialPushArgs(host: RemoteHost): string[] {
  return [...sshBase(host), sshDestination(host), `${SHARED_HOST_PUSH_GUARD}${credentialPushScript(deviceLabel())}`];
}

export interface CredentialPushOutcome {
  pushed: boolean;
  /** Why nothing was pushed (unusable local credential — logged-out stub,
   * expired access token, no credential at all). */
  reason?: string;
  /** The exact blob that went over the wire, so callers can dedupe pushes by
   * content instead of re-reading (and possibly racing) the store. */
  cred?: string;
  /** What happened there, when the machine only gets renewals (recordsHost.ts). */
  said?: string;
}

/**
 * The credential a remote runs on, gated for remote use: the fleet store's
 * bearer (what this machine's sessions run on, a setup-token when the account
 * has one) and the keychain login only where there is no fleet. The machine
 * login is not what sessions here use, so it can sit signed out for days while
 * everything here works; pushing it left every host on "Login expired" from
 * 2026-10-11 to 10-12. Only a blob with a LIVE access token ships: the remote
 * must never self-refresh (its rotated refresh token would invalidate the
 * primary's), so an expired or logged-out blob would just park every remote
 * session on "Login expired".
 */
export function readPushableCredential(): { cred: string | null; reason?: string } {
  return gatePushableCredential((fleetOnPoolCopy() ? null : readFleetCredential()) ?? readLocalCredential());
}

export async function readPushableCredentialAsync(): Promise<{ cred: string | null; reason?: string }> {
  return gatePushableCredential((fleetOnPoolCopy() ? null : await readFleetCredentialAsync()) ?? (await readLocalCredentialAsync()));
}

/** The fleet runs on a pool copy (ccPool.ts): its token goes only where the
 *  server sealed it, never to this machine's hosts (they draw their own). */
function fleetOnPoolCopy(): boolean {
  const profile = readFleetState()?.profile;
  return !!profile && !!readProfileIndex().profiles[profile]?.pool_share_id;
}

function gatePushableCredential(cred: string | null): { cred: string | null; reason?: string } {
  const health = credentialHealth(cred);
  if (!health.pushable) return { cred: null, reason: health.reason ?? "no credential" };
  return { cred: cred! };
}

/** The remote already holds a Claude login that can serve a request now. */
export function remoteClaudeLoginLive(host: RemoteHost): boolean {
  try {
    return credentialHealth(ssh(host, "cat ~/.claude/.credentials.json 2>/dev/null || true")).pushable;
  } catch {
    return false;
  }
}

/**
 * Copy the current CC credential to the remote (the remote's claude reads the
 * FILE form). Piped via ssh stdin so the secret never lands on disk locally or
 * in argv. Skips (with a reason) when the local credential is unusable.
 */
export function copyCredentialToRemote(host: RemoteHost): CredentialPushOutcome {
  const gate = readPushableCredential();
  if (!gate.cred) return { pushed: false, reason: gate.reason };
  if (renewsAtMost(host)) return renewed(renew(host, "claude", claudeFor(host, gate.cred)), gate.cred);
  try {
    execFileSync("ssh", credentialPushArgs(host), { input: gate.cred });
  } catch (err) {
    if ((err as { status?: number }).status === SHARED_HOST_REFUSED_STATUS) return { pushed: false, reason: SHARED_HOST_REFUSAL };
    throw err;
  }
  return { pushed: true, cred: gate.cred };
}

/**
 * Async variant for the daemon's periodic refresh: a sync ssh would block the
 * event loop (heartbeats, delivery) for the round-trip. Hard 60s kill so a
 * wedged ssh can't leak.
 */
export async function copyCredentialToRemoteAsync(host: RemoteHost): Promise<CredentialPushOutcome> {
  const gate = await readPushableCredentialAsync();
  if (!gate.cred) return { pushed: false, reason: gate.reason };
  const cred = gate.cred;
  if (renewsAtMost(host)) return renewed(await renewAsync(host, "claude", claudeFor(host, cred)), cred);
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ssh", credentialPushArgs(host), { stdio: ["pipe", "ignore", "pipe"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("credential push timed out"));
    }, 60_000);
    let stderr = "";
    child.stderr?.on("data", (d) => { stderr += d; });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(code === SHARED_HOST_REFUSED_STATUS ? SHARED_HOST_REFUSAL : `ssh exited ${code}: ${stderr.slice(0, 200)}`));
    });
    child.stdin.write(cred);
    child.stdin.end();
  });
  return { pushed: true, cred };
}

// --------------------------------------------------------------------------
// Provider API keys (pl-207): the per-user managed-key store syncs device→device
// exactly like the CC credential — piped over ssh stdin into the remote's 0600
// store file, so the secret never lands on local disk or in argv, and never in
// Convex. The remote daemon reads the file it lands in for its launch injection.
// --------------------------------------------------------------------------

/** ssh argv that writes stdin to the remote's provider-key store. */
function providerKeysPushArgs(host: RemoteHost): string[] {
  return [...sshBase(host), sshDestination(host), `${SHARED_HOST_PUSH_GUARD}${replaceFromStdin("~/.codecast", "provider-keys.json")}`];
}

export interface ProviderKeysPushOutcome {
  pushed: boolean;
  reason?: string;
  said?: string;
}

/**
 * Copy the provider-key store blob to a remote host. `blob` is the exact serialized
 * store (from writeProviderKeyStore). One without keys, and null for a store that is
 * gone here for good, remove the remote file, unless the machine's never-touch list
 * holds it. Async (mirrors the credential push) with a hard 60s kill so a wedged ssh can't leak.
 */
export async function copyProviderKeysToRemoteAsync(host: RemoteHost, blob: string | null): Promise<ProviderKeysPushOutcome> {
  if (renewsAtMost(host)) return blob === null ? leftOut(host, KEYS_STAY) : renewed(await renewAsync(host, "keys", keysFor(host, blob)));
  const clears = !hasKeys(blob);
  const argv = clears ? [...sshBase(host), sshDestination(host), `${SHARED_HOST_PUSH_GUARD}${CLEAR_KEYS}`] : providerKeysPushArgs(host);
  let stdout = "";
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ssh", argv, { stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.on("data", (d) => { stdout += d; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("provider-key push timed out")); }, 60_000);
    let stderr = "";
    child.stderr?.on("data", (d) => { stderr += d; });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(code === SHARED_HOST_REFUSED_STATUS ? SHARED_HOST_REFUSAL : `ssh exited ${code}: ${stderr.slice(0, 200)}`));
    });
    if (!clears) child.stdin.write(blob);
    child.stdin.end();
  });
  return clears && /^held$/m.test(stdout) ? { pushed: true, said: KEYS_HELD } : { pushed: true };
}

// --------------------------------------------------------------------------
// Agent logins (codex, grok, gemini, opencode, pi + provider keys from
// settings.json): ONE bundle, ONE ssh round trip, applied on the host by the
// python receiver (remote/agentAuthReceiver.py.ts). Same transport rules as
// the credential push: ssh stdin only, umask 077, hard 60s kill.
// --------------------------------------------------------------------------

/** ssh argv that runs a receiver with its JSON on stdin. -B: a Mac's python3 would leave its cache in the home there. */
function receiverArgs(host: RemoteHost, program: string): string[] {
  return [...sshBase(host), sshDestination(host), `${SHARED_HOST_PUSH_GUARD}umask 077; python3 -B -c ${shq(program)}`];
}

/**
 * Push an agent auth bundle to a host (sync — the prepare path). Transport
 * failures come back as `pushed:false` with a reason rather than throwing:
 * a host with the Claude login alone is still useful.
 */
export function copyAgentAuthToRemote(host: RemoteHost, bundle: AgentAuthBundle): AgentAuthPushOutcome {
  return renewsAtMost(host) ? renew(host, "agents", agentsFor(host, bundle)) : runReceiver(host, AGENT_AUTH_RECEIVER, bundle);
}

function runReceiver(host: RemoteHost, program: string, input: unknown): AgentAuthPushOutcome {
  const r = spawnSync("ssh", receiverArgs(host, program), {
    input: JSON.stringify(input), encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: process.env,
  });
  if (r.error) return { pushed: false, kept: [], reason: `ssh failed (${(r.error as NodeJS.ErrnoException).code ?? r.error.message})` };
  return parseAgentAuthReceiverOutput(r.stdout ?? "", r.status, r.stderr ?? "");
}

/** Async twin for the daemon's timers: a sync ssh would block the event loop. Hard 60s SIGKILL. */
export async function copyAgentAuthToRemoteAsync(host: RemoteHost, bundle: AgentAuthBundle): Promise<AgentAuthPushOutcome> {
  return renewsAtMost(host) ? renewAsync(host, "agents", agentsFor(host, bundle)) : runReceiverAsync(host, AGENT_AUTH_RECEIVER, bundle);
}

/** A machine whose home stays as it is (copiesTo) gets its sign-ins renewed at most, never written whole. */
const renewsAtMost = (host: RemoteHost): boolean => !copiesTo(host).home;
/** What such a machine gets when it takes no sign-ins either: nothing, and it is not dialed. */
const nothingSent = (host: RemoteHost): AgentAuthPushOutcome | undefined => (copiesTo(host).signIns === "none" ? { ...leftOut(host, "no sign-ins sent there"), kept: [] } : undefined);
/** The renew-only push (renewOnly.py.ts), for a machine that renews at most. */
const renew = (host: RemoteHost, kind: RenewalKind, body: unknown) => nothingSent(host) ?? renewalOutcome(host, kind, runReceiver(host, RENEW_RECEIVER, { kind, body, from: localDeviceId() }));
const renewAsync = async (host: RemoteHost, kind: RenewalKind, body: unknown) => nothingSent(host) ?? renewalOutcome(host, kind, await runReceiverAsync(host, RENEW_RECEIVER, { kind, body, from: localDeviceId() }));

/** A failed renewal throws like any other failed push of a login. */
function renewed(r: AgentAuthPushOutcome, cred?: string): CredentialPushOutcome {
  if (!r.pushed) throw new Error(r.reason);
  return { pushed: true, ...(cred ? { cred } : {}), said: r.said };
}

function runReceiverAsync(host: RemoteHost, program: string, input: unknown): Promise<AgentAuthPushOutcome> {
  return new Promise<AgentAuthPushOutcome>((resolve) => {
    const child = spawn("ssh", receiverArgs(host, program), { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (o: AgentAuthPushOutcome) => { if (!settled) { settled = true; clearTimeout(timer); resolve(o); } };
    const timer = setTimeout(() => { child.kill("SIGKILL"); done({ pushed: false, kept: [], reason: "agent auth push timed out" }); }, 60_000);
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
    child.on("error", (err) => done({ pushed: false, kept: [], reason: `ssh failed (${err.message})` }));
    child.on("close", (code) => done(parseAgentAuthReceiverOutput(stdout, code, stderr)));
    child.stdin.on("error", () => { /* the receiver exited first; close reports it */ });
    child.stdin.write(JSON.stringify(input));
    child.stdin.end();
  });
}

/**
 * A trust-only bundle for a moved session's top-level dir on the host
 * (`cast remote move`): codex on 0.153.4 trusts a worktree under a trusted
 * checkout, but a moved session's remoteCwd is its own directory under
 * ~/work, so it needs its own `[projects."…"]` table. No files, no env, no
 * stamp. Needs this laptop's login for the receiver's identity check.
 */
export function ensureRemoteCodexTrust(host: RemoteHost, remoteCwd: string, origin?: { userId: string; deviceId: string }): AgentAuthPushOutcome {
  let who = origin;
  if (!who) {
    const cfg = readLocalConfig();
    if (cfg?.user_id) who = { userId: cfg.user_id, deviceId: localDeviceId() };
  }
  if (!who) return { pushed: false, kept: [], reason: "not logged in on this laptop — cast login" };
  if (renewsAtMost(host)) return { ...leftOut(host, "no trust entry added"), kept: [] };
  return copyAgentAuthToRemote(host, trustOnlyBundle(who, [remoteCwd]));
}

// --------------------------------------------------------------------------
// Push / Pull
// --------------------------------------------------------------------------

export interface SyncVerification {
  branch: string;
  /** The commit the remote's branch is expected to be at: this folder's HEAD
   * (a pushed snapshot is unfolded back to its parent, see gitPushWorktree). */
  localHead: string;
  remoteHead: string | null;
  headsMatch: boolean;
  /** Changes in the remote's tree beyond what was handed over (0 = exactly the
   * handed-over tree); null when the check itself failed. */
  remoteDirty: number | null;
}

/**
 * Prove the transfer landed: the remote checkout must sit at this folder's
 * commit with this folder's working tree. updateInstead + the checkout/reset
 * in gitPushWorktree should guarantee this — this check is what turns
 * "should" into a fact the move can report (and the moved agent can be told)
 * instead of a silent assumption. Best-effort: an unreachable remote reads as
 * heads-unknown, never as a throw that aborts the move.
 *
 * `expectedHead` is what the push actually sent. Pass it whenever a snapshot was
 * pushed: the remote then sits at the snapshot's parent with the snapshot's tree
 * uncommitted in its folder. Omitted (e.g. `cast remote back`), it falls back to
 * the local tip and a clean remote tree.
 */
export function verifyRemoteSync(
  host: RemoteHost,
  localCwd: string,
  remoteCwd: string,
  expectedHead?: string,
): SyncVerification {
  const branch = currentBranch(localCwd);
  const sent = expectedHead ?? git(localCwd, ["rev-parse", "HEAD"]);
  const unfolded = !!expectedHead && isWipSnapshotMessage(gitSafe(localCwd, ["show", "-s", "--format=%B", sent]).out);
  const localHead = unfolded ? git(localCwd, ["rev-parse", `${sent}^`]) : sent;
  const tree = git(localCwd, ["rev-parse", `${sent}^{tree}`]);
  let remoteHead: string | null = null;
  let remoteDirty: number | null = null;
  try {
    // The remote's working tree as a tree id, through a throwaway index (the
    // same recipe as snapshotTree), so uncommitted and untracked work count.
    const lines = ssh(
      host,
      `cd ${shq(remoteCwd)} && git rev-parse HEAD && t=$(mktemp -d) && (${snapshotTreeShell("$t/index", moveExcludes(localCwd))} && GIT_INDEX_FILE="$t/index" git diff-index --cached --name-only ${shq(tree)} | wc -l); s=$?; rm -rf "$t"; exit $s`,
    ).trim().split("\n");
    remoteHead = lines[0]?.trim() || null;
    const dirty = parseInt(lines[2]?.trim() ?? "", 10);
    remoteDirty = lines[1]?.trim() === tree ? 0 : Number.isNaN(dirty) ? null : dirty;
  } catch { /* verification unavailable — report unknown, don't block the move */ }
  return { branch, localHead, remoteHead, headsMatch: remoteHead === localHead, remoteDirty };
}

export interface MoveResult {
  sessionId: string;
  localCwd: string;
  remoteCwd: string;
  /** The host checkout the session's folder is in (repositories only). */
  remoteRoot?: string;
  remoteProjectDir: string;
  /** Present for git worktrees; rsync'd plain directories have no cheap
   * content proof. */
  verification?: SyncVerification;
  /** The commit this push landed: the folder's snapshot, uncommitted work included. */
  pushedHead?: string;
  /** Other repositories and folders the move brought (the batch row's bring_paths). */
  brought?: BroughtPath[];
  /** Credential files that stayed on this machine (leaveBehind.ts), absolute. */
  left?: string[];
}

/** One extra path a move brought, where it went, and how it crossed. */
export interface BroughtPath {
  local: string;
  remote: string;
  kind: "repo" | "folder";
  /** The commit a repository landed at, for the way home. */
  head?: string;
  /** Credential files that stayed on this machine, absolute. */
  left?: string[];
  /** Why it did not cross; the move went on without it. */
  error?: string;
}

/**
 * Where a folder of this machine lives on the host: the same place under the
 * host's home (`~/src/codecast` here is `~/src/codecast` there), so a path
 * reads the same on both. The home itself and folders outside it have no such
 * place and go under `remoteBaseDir` by name. For a repository it is the MAIN
 * checkout there: where every moved session lands (merged in, see
 * gitPushWorktree), the path a shared cloud session holds, and where cloud
 * prepare clones.
 */
export function remoteRepoPath(host: RemoteHost, localGitRoot: string): string {
  const rel = path.relative(laptopHome(), localGitRoot);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return path.posix.join(remoteHome(host), ...rel.split(path.sep));
  return path.posix.join(host.remoteBaseDir, path.basename(localGitRoot));
}

/**
 * Moves once landed beside a busy host checkout in a clone of their own
 * (`<checkout>-mv-<batch>`); they merge into the checkout now, and the clones
 * left on hosts are swept once nothing holds them (hostDiskSweep). A clone
 * stands in for its checkout the way a worktree does: the session belongs to
 * the same repository, so its root (and the project the app names it by) is
 * the checkout's, not the clone folder's.
 */
export const MOVE_CLONE_RE = /-mv-[a-z0-9]+$/;

/** The checkout a move clone stands in for, or `root` itself when it is not one (or that checkout is gone). */
export function checkoutOfMoveClone(root: string, exists: (p: string) => boolean = (p) => fs.existsSync(path.join(p, ".git"))): string {
  if (!MOVE_CLONE_RE.test(root)) return root;
  const main = root.replace(MOVE_CLONE_RE, "");
  return exists(main) ? main : root;
}

/**
 * Push a local session to the remote Mac. Returns the remote placement.
 *
 * `skipTree`: the working tree at this session's cwd was already pushed to
 * the same host moments ago (a bulk migration moving several sessions that
 * share one worktree) — only the transcript and credential go this time. The
 * tree push is idempotent for git worktrees, but a plain directory rsyncs
 * with --delete, and two sessions in one directory must not race that.
 */
export async function pushSession(sessionId: string, host: RemoteHost, opts: { skipTree?: boolean; pushedHead?: string; bring?: string[] } = {}): Promise<MoveResult> {
  const s = resolveLocalSession(sessionId);
  // The checkout moves whole, and the session lands in the same folder of it
  // it ran in here (a session in packages/web resumes in packages/web).
  const repo = isWorktree(s.cwd);
  const root = repo ? gitRootOf(s.cwd) : s.cwd;
  const remoteRoot = remoteRepoPath(host, root);
  const remoteCwd = path.posix.join(remoteRoot, ...path.relative(root, s.cwd).split(path.sep).filter(Boolean));
  const remoteProjectDir = path.posix.join(
    remoteHome(host), ".claude", "projects",
    claudeProjectDirName(remoteCwd),
  );

  // 0. what stays here, settled for every folder before anything crosses: a
  //    refusal must not leave half a move behind it.
  const left = repo ? leftBehindInRepo(root) : leftBehindInFolder(s.cwd);
  for (const p of opts.bring ?? []) leftInPath(p);

  // 1. credential (fresh — token TTL ~1h). An unusable local credential skips
  //    (never replicate a logged-out/expired blob); the daemon's push loop
  //    heals the remote within a minute of the local login recovering.
  host = await withReservation(host);
  const kept = homeRefused(host); if (kept) throw new Error(`nothing was moved to ${host.address}: ${kept}`);
  const credPush = copyCredentialToRemote(host);
  if (!credPush.pushed) {
    console.error(`WARNING: credential not pushed (${credPush.reason}) — the moved session will hit "Login expired" until the local login is healthy`);
  }
  // 2. host git readiness BEFORE the first commit lands there: known_hosts,
  //    the device key, and the mirrored identity (or the global placeholder)
  //    in the host's ~/.gitconfig. Non-fatal: a move must not be lost to it.
  if (repo) {
    try {
      const { ensureHostGitReady } = await import("../cloud/hostGit.js");
      ensureHostGitReady(host, { localGitRoot: root, repoPath: remoteRoot, onProgress: (m) => console.error(`  ${m}`) });
    } catch (err) {
      console.error(`WARNING: host git setup skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // 3. working tree — git-over-SSH for repos (full git on the remote), else rsync
  let verification: SyncVerification | undefined;
  let pushedHead: string | undefined;
  if (opts.skipTree) {
    // Nothing to push; prove the tree is still there and at the tip the
    // sibling pushed (its snapshot, never this folder's plain HEAD).
    if (repo) verification = verifyRemoteSync(host, root, remoteRoot, opts.pushedHead);
  } else if (repo) {
    const { head, cloned } = await gitPushWorktree(host, root, remoteRoot, seedFor(host, root));
    pushedHead = head;
    const copied = copyGitignoredFiles(host, root, remoteRoot, { left }); // .env etc, not carried by git
    await addHeld(root, CLOUD_SEED_EXCLUDES, copied, left);
    await hostStarters((cmd) => ssh(host, cmd), root, remoteRoot, cloned);
    // Verify against what landed (the merged commit), not local HEAD.
    verification = verifyRemoteSync(host, root, remoteRoot, head);
  } else {
    pushFolder(host, s.cwd, remoteCwd, left);
  }
  reportLeft(left);
  const brought: BroughtPath[] = [];
  for (const p of opts.bring ?? []) brought.push(await pushPath(host, p));
  // 4. transcript, its laptop paths rewritten to the host's, and the session
  //    folder beside it: the tool outputs the transcript refers to by path
  //    (tool-results) and its workflow scripts. Subagent transcripts stay.
  const relocated = relocatedTranscriptCopy(s.jsonlPath, { home: laptopHome(), cwd: s.cwd }, { home: remoteHome(host), cwd: remoteCwd });
  try {
    rsyncFileInto(host, relocated.file, remoteProjectDir);
  } finally {
    fs.rmSync(relocated.dir, { recursive: true, force: true });
  }
  const sessionDir = path.join(s.projectDir, sessionId);
  if (fs.existsSync(sessionDir)) rsyncSessionDir(sessionDir, path.posix.join(remoteProjectDir, sessionId), host, "up");

  return { sessionId, localCwd: s.cwd, remoteCwd, ...(repo ? { remoteRoot } : {}), remoteProjectDir, verification, pushedHead, ...(brought.length ? { brought } : {}), ...(left.length ? { left } : {}) };
}

/** A path brought whole moves as a repository only from its own top level. */
const movesAsRepo = (p: string) => isWorktree(p) && gitRootOf(p) === p;

/** The credential files bringing `p` leaves on this machine; throws when that cannot be told. */
export function leftInPath(p: string): string[] {
  return movesAsRepo(p) ? leftBehindInRepo(p) : leftBehindInFolder(p);
}

/** A linked worktree seeds from the host's checkout of its main repository, so only its own snapshot crosses. */
function seedFor(host: RemoteHost, root: string): string | undefined {
  const main = path.dirname(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  return main !== root ? remoteRepoPath(host, main) : undefined;
}

/** A session's folder beside its transcript, without the subagent transcripts (large, and nothing a resume reads). */
function rsyncSessionDir(localDir: string, remoteDir: string, host: RemoteHost, way: "up" | "down") {
  const remote = `${sshDestination(host)}:${remoteDir.replace(/\/?$/, "/")}`;
  const local = `${localDir.replace(/\/?$/, "/")}`;
  if (way === "up") ssh(host, `mkdir -p ${shq(remoteDir)}`);
  else fs.mkdirSync(localDir, { recursive: true });
  execFileSync("rsync", ["-az", "--update", "--exclude", "/subagents/", "-e", rsyncShell(host), ...(way === "up" ? [local, remote] : [remote, local])], { stdio: "pipe", maxBuffer: 64 * 1024 * 1024 });
}

/**
 * A folder moved as files: everything but what git ignores and FOLDER_EXCLUDES.
 * Other sessions may share the host's copy too, so nothing there is deleted,
 * and a file changed there more recently than here stays. A repository with no
 * commit yet stays one on the host, on the same branch, and its gitignored
 * secrets (.env) come along as they would for a checkout with commits.
 */
function pushFolder(host: RemoteHost, localDir: string, remoteDir: string, left: string[]): void {
  ssh(host, `mkdir -p ${shq(remoteDir)}`);
  rsyncUp(host, localDir, remoteDir);
  const unborn = gitSafe(localDir, ["symbolic-ref", "--short", "HEAD"]);
  if (unborn.ok && !isWorktree(localDir)) {
    const top = gitRootOf(localDir);
    const remoteTop = remoteRepoPath(host, top);
    ssh(host, `mkdir -p ${shq(remoteTop)} && cd ${shq(remoteTop)} && { git rev-parse --git-dir >/dev/null 2>&1 || git init -q -b ${shq(unborn.out)}; }`);
    copyGitignoredFiles(host, top, remoteTop, { left });
  } else if (setupPathsStay(localDir).length) copyGitignoredFiles(host, localDir, remoteDir, { left }); // kept out of the rsync, so they go trimmed
}

/**
 * Bring another repository or folder the session works in to the same place
 * on the host: a repository with commits lands like the session's own checkout
 * (merged beside whatever the host has there), anything else as files. A path
 * that cannot cross is reported, never fatal: the session still moves.
 */
export async function pushPath(host: RemoteHost, localPath: string): Promise<BroughtPath> {
  const remote = remoteRepoPath(host, localPath);
  const repo = movesAsRepo(localPath);
  try {
    const left = leftInPath(localPath);
    if (repo) {
      const { head, cloned } = await gitPushWorktree(host, localPath, remote, seedFor(host, localPath));
      await addHeld(localPath, CLOUD_SEED_EXCLUDES, copyGitignoredFiles(host, localPath, remote, { left }), left);
      await hostStarters((cmd) => ssh(host, cmd), localPath, remote, cloned);
      reportLeft(left);
      return { local: localPath, remote, kind: "repo", head, ...(left.length ? { left } : {}) };
    }
    if (!fs.existsSync(localPath)) throw new Error("no longer exists here");
    pushFolder(host, localPath, remote, left);
    reportLeft(left);
    return { local: localPath, remote, kind: "folder", ...(left.length ? { left } : {}) };
  } catch (e) {
    return { local: localPath, remote, kind: repo ? "repo" : "folder", error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
}

/**
 * Bring a path the move brought back home. A repository comes back like the
 * session's checkout; a folder gains what the host added or changed and loses
 * nothing, since this machine may have written there too.
 */
export async function pullPath(host: RemoteHost, b: BroughtPath): Promise<string | null> {
  if (b.error) return null;
  try {
    if (b.kind === "repo") {
      const r = await gitPullWorktree(host, b.local, b.remote, b.head);
      return r.ff && !r.conflicts?.length ? null : (r.reason ?? `conflicts in ${r.conflicts?.join(", ")}`);
    }
    rsyncFolder(b.local, ["-az", "--update", "-e", rsyncShell(host)], `${sshDestination(host)}:${b.remote.replace(/\/?$/, "/")}`, `${b.local.replace(/\/?$/, "/")}`, b.left);
    return null;
  } catch (e) {
    return (e instanceof Error ? e.message : String(e)).slice(0, 300);
  }
}

/**
 * A transcript's text as the machine it lands on reads it: the checkout, the
 * project's Claude directory and the home each rewritten from one machine's
 * path to the other's (longest first), so a resumed agent's history names
 * files that exist where it now runs. Only whole paths change: a path that
 * merely starts with the checkout's name is left alone.
 */
export function relocateTranscript(text: string, from: { home: string; cwd: string }, to: { home: string; cwd: string }): string {
  const projects = (m: { home: string; cwd: string }) => path.posix.join(m.home, ".claude", "projects", claudeProjectDirName(m.cwd));
  return remapContextPaths(text, {
    fromHome: from.home,
    toHome: to.home,
    pathMappings: [{ from: projects(from), to: projects(to) }, { from: from.cwd, to: to.cwd }],
  });
}

/** The transcript relocated into a temp directory under its own name (rsyncFileInto keeps the basename); the caller removes the directory. */
function relocatedTranscriptCopy(jsonlPath: string, from: { home: string; cwd: string }, to: { home: string; cwd: string }): { file: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-move-transcript-"));
  const file = path.join(dir, path.basename(jsonlPath));
  fs.writeFileSync(file, relocateTranscript(fs.readFileSync(jsonlPath, "utf-8"), from, to), { mode: 0o600 });
  return { file, dir };
}

/** The top level of the checkout a session runs in — a linked worktree's OWN root, not the main repository's. */
export function gitRootOf(cwd: string): string {
  return gitSafe(cwd, ["rev-parse", "--show-toplevel"]).out.trim() || cwd;
}

/**
 * Pull a session's latest state back to local. Transcript via rsync; working
 * tree via git fast-forward (no clobber) for repos, else rsync. Returns
 * whether the working-tree pull fast-forwarded cleanly.
 */
/**
 * `aloneInCheckout`: asked once the work is home cleanly, with the host
 * checkout's path; true when no other session works there, which lets the
 * session's leftovers be cleared from it (clearHostLeftovers). Callers whose
 * session stays on the host pass nothing.
 */
export async function pullSession(
  sessionId: string,
  host: RemoteHost,
  move: MoveResult,
  opts: { aloneInCheckout?: (remoteRoot: string) => Promise<boolean>; hostFolderInRepo?: boolean; leaveFiles?: boolean; say?: (stage: string) => Promise<void> } = {},
): Promise<{ ff: boolean; reason?: string; appliedWork?: boolean; conflicts?: string[]; hostKept?: string; hostCleared?: boolean }> {
  // A refusal to touch the folder comes before anything is copied back.
  if (!opts.leaveFiles && !isWorktree(move.localCwd) && !homeFolderKept(move, { remote: remoteHome(host), local: laptopHome() })) leftBehindInFolder(move.localCwd);
  await opts.say?.("copying the conversation");
  // transcript back (rsync into the project dir)
  const remoteJsonl = path.posix.join(move.remoteProjectDir, `${sessionId}.jsonl`);
  const localProjectDir = path.join(CLAUDE_PROJECTS, claudeProjectDirName(move.localCwd));
  rsyncFileDownInto(host, remoteJsonl, localProjectDir);
  // …and its host paths rewritten back to this machine's.
  const localJsonl = path.join(localProjectDir, `${sessionId}.jsonl`);
  const tmp = `${localJsonl}.cast-relocate`;
  fs.writeFileSync(tmp, relocateTranscript(fs.readFileSync(localJsonl, "utf-8"), { home: remoteHome(host), cwd: move.remoteCwd }, { home: laptopHome(), cwd: move.localCwd }), { mode: 0o600 });
  fs.renameSync(tmp, localJsonl);
  try {
    rsyncSessionDir(path.join(localProjectDir, sessionId), path.posix.join(move.remoteProjectDir, sessionId), host, "down");
  } catch { /* a host session folder that was never written: nothing to bring */ }
  for (const b of move.brought ?? []) {
    const why = await pullPath(host, b);
    if (why) console.error(`WARNING: ${b.local} did not come back: ${why}`);
  }
  // working tree back, unless the move asked to leave it there
  if (opts.leaveFiles) return { ff: true, hostKept: "the files stayed on the host, as the move asked" };
  // A home folder is the whole machine's files: copying the host's over this
  // one (with --delete) would wipe it. Only the transcript moves.
  const homeKept = homeFolderKept(move, { remote: remoteHome(host), local: laptopHome() });
  if (homeKept) return { ff: true, hostKept: homeKept };
  // A host folder in no repository has no git work to replay, and its loose
  // copies would replace the files of a checkout here: they stay on the host.
  if (opts.hostFolderInRepo === false && isWorktree(move.localCwd)) return { ff: true, hostKept: "the host folder is not a git repository" };
  await opts.say?.("copying the files");
  if (isWorktree(move.localCwd)) {
    // Where the host's work began: the commit this move pushed, else the one the host was at when the session landed.
    // Whole checkout to whole checkout: the session's own folder in it is only where it runs.
    const localRoot = gitRootOf(move.localCwd);
    const remoteRoot = move.remoteRoot ?? move.remoteCwd;
    const pulled = await gitPullWorktree(host, localRoot, remoteRoot, move.pushedHead ?? move.verification?.remoteHead ?? undefined);
    if (!pulled.ff || pulled.conflicts?.length || !opts.aloneInCheckout) return pulled;
    const there = copiesTo(await withReservation(host)); // one kept for its records keeps its checkout, whoever else works in it
    if (!there.home) return { ...pulled, hostKept: there.why };
    if (!(await opts.aloneInCheckout(remoteRoot).catch(() => false))) return { ...pulled, hostKept: "another session works in the host checkout" };
    const kept = clearHostLeftovers(host, localRoot, remoteRoot);
    return kept ? { ...pulled, hostKept: kept } : { ...pulled, hostCleared: true };
  }
  rsyncDown(host, move.remoteCwd, move.localCwd, { delete: true, keep: move.left });
  return { ff: true };
}

/**
 * Copy gitignored files git won't carry (.env family, credentials) into the
 * remote worktree. The file list is the same one `cast ws acquire` uses —
 * the resolved workspace manifest's setup.copy (detection + workspace.toml +
 * .wt-setup-files) — so a project that declares extra secrets for local
 * worktrees automatically gets them on the remote too. Falls back to the .env
 * family when the manifest declares nothing (non-node projects, no config).
 *
 * The entries come out of a file in the repository, so they go through the
 * same strict collector the cloud path uses (workspace/copyFiles.ts) before
 * anything is joined into a path: this used to join them raw into both the
 * local worktree and the remote one, so `../../.aws/credentials` copied a file
 * outside the repository to a directory outside the remote worktree. An
 * invalid manifest fails here rather than falling back to the .env list, which
 * would hide the rejection.
 *
 * The credential files a move leaves behind (leaveBehind.ts) are never copied,
 * whatever the manifest says; `left` collects the ones it asked for.
 *
 * Reports what it refused through `onWarn`; a transfer that silently shrank is
 * worse than one that says why.
 */
export function copyGitignoredFiles(
  host: RemoteHost,
  localCwd: string,
  remoteCwd: string,
  // The two process boundaries are injectable so a regression can assert what
  // this WOULD transfer without an ssh or an rsync ever running.
  opts: { onWarn?: (msg: string) => void; rsync?: (args: string[]) => void; mkdirRemote?: (dir: string) => void; left?: string[] } = {},
): string[] {
  const warn = opts.onWarn ?? ((m: string) => console.error(`WARNING: ${m}`));
  const rsync = opts.rsync ?? ((args: string[]) => { execFileSync("rsync", args, { stdio: "pipe" }); });
  const mkdirRemote = opts.mkdirRemote ?? ((d: string) => { ssh(host, `mkdir -p ${shq(d)}`); });

  let root: string;
  try {
    root = fs.realpathSync(localCwd);
  } catch {
    return [];
  }

  let candidates: string[];
  try {
    candidates = copyEntriesOrUsual(root);
  } catch (err) {
    // A manifest that exists and cannot be read is a declaration this transfer must not guess around.
    if (!(err instanceof InvalidWorkspaceManifest)) throw err;
    warn(`setup-file copy skipped: ${err.message}`);
    return [];
  }

  let files: string[];
  try {
    files = collectCopyFiles(root, candidates);
  } catch (err) {
    warn(`setup-file copy refused: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }

  const copied: string[] = [];
  const names = leftOutNames(root);
  for (const rel of withoutLeftBehind(root, files, opts.left)) {
    let destDir: string;
    try {
      destDir = path.posix.dirname(containedRemotePath(remoteCwd, rel));
    } catch (err) {
      warn(`setup-file copy refused: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const local = path.join(root, rel);
    try {
      if (destDir !== remoteCwd) mkdirRemote(destDir);
      sendTrimmed(local, rel, names, (from) => rsync(["-az", "-e", rsyncShell(host), from, `${sshDestination(host)}:${destDir}/`]));
      copied.push(rel);
    } catch (err) { if (err instanceof HeldBack) warn(err.message); /* else best-effort */ }
  }
  return copied;
}

/**
 * Make the remote claude able to resume non-interactively in `remoteCwd`:
 *   - seed ~/.claude.json so the first-run theme/onboarding picker is skipped
 *   - pre-trust the worktree path so the folder-trust dialog is skipped
 * Without this, a resumed session hangs on an interactive prompt.
 */
export function ensureRemoteClaudeReady(host: RemoteHost, remoteCwd: string): void {
  const script = `python3 - ${shq(remoteCwd)} << 'PY'
import json, os, sys
p = os.path.expanduser("~/.claude.json")
try:
    d = json.load(open(p))
except Exception:
    d = {}
d.setdefault("hasCompletedOnboarding", True)
d.setdefault("theme", "dark")
d.setdefault("bypassPermissionsModeAccepted", True)
d.setdefault("hasSeenAutoDefaultNudge", True)
d.setdefault("projects", {})
d["projects"][sys.argv[1]] = {"hasTrustDialogAccepted": True, "hasCompletedProjectOnboarding": True, "allowedTools": [], "projectOnboardingSeenCount": 1}
json.dump(d, open(p, "w"), indent=1)
print("claude ready for", sys.argv[1])
PY`;
  ssh(host, script);
}

/** Re-copy a fresh credential to the remote (the local keychain stays current;
 * the remote copy expires after ~1h). Call around remote activity. */
export function refreshRemoteCredential(host: RemoteHost): CredentialPushOutcome {
  return copyCredentialToRemote(host);
}

const SCALEWAY_DIR = path.join(defaultConfigDir(), "scaleway");

/**
 * Every usable Scaleway Mac, as RemoteHosts. Stopped entries are excluded —
 * a Mac marked stopped is gone or deliberately retired, and pushing
 * credentials at a dead IP is a failure log on every tick for nothing.
 */
export function listScalewayHosts(): RemoteHost[] {
  const hostsFile = path.join(SCALEWAY_DIR, "hosts.json");
  if (!fs.existsSync(hostsFile)) return [];
  try {
    const { hosts } = JSON.parse(fs.readFileSync(hostsFile, "utf-8")) as {
      hosts: Array<{ id: string; address: string; sshUsername: string; stopped?: boolean }>;
    };
    return hosts.filter((h) => !h.stopped).map((h) => {
      const perHost = path.join(SCALEWAY_DIR, h.id, "id_ed25519");
      const fallback = path.join(SCALEWAY_DIR, "d7_id_ed25519");
      return {
        address: h.address,
        user: h.sshUsername || "m1",
        keyPath: fs.existsSync(perHost) ? perHost : fallback,
        remoteBaseDir: `/Users/${h.sshUsername || "m1"}/work`,
      };
    });
  } catch {
    return [];
  }
}

/** Load a usable remote Mac host from the Scaleway registry (shared by CLI + daemon). */
export function loadRemoteHost(hostId?: string): RemoteHost {
  const hostsFile = path.join(SCALEWAY_DIR, "hosts.json");
  if (!fs.existsSync(hostsFile)) {
    throw new Error(`No remote hosts registered (${hostsFile}).`);
  }
  const { hosts } = JSON.parse(fs.readFileSync(hostsFile, "utf-8")) as {
    hosts: Array<{ id: string; address: string; sshUsername: string; stopped?: boolean }>;
  };
  const host = hostId ? hosts.find((h) => h.id === hostId) : hosts.find((h) => !h.stopped) ?? hosts[0];
  if (!host) throw new Error(`No usable remote host found in ${hostsFile}`);
  const perHost = path.join(SCALEWAY_DIR, host.id, "id_ed25519");
  const fallback = path.join(SCALEWAY_DIR, "d7_id_ed25519");
  const keyPath = fs.existsSync(perHost) ? perHost : fallback;
  return {
    address: host.address,
    user: host.sshUsername || "m1",
    keyPath,
    remoteBaseDir: `/Users/${host.sshUsername || "m1"}/work`,
  };
}

/**
 * Transfer-only half of a move (the local-machine actions): push the worktree
 * (git-over-SSH), relocate the transcript, copy a fresh credential, and prep
 * remote claude (onboarding + folder trust). Returns the remote placement.
 * The OWNERSHIP flip + resume is a separate Convex mutation the caller runs.
 */
export async function performMoveToRemote(host: RemoteHost, sessionId: string): Promise<MoveResult> {
  // A host whose cast cannot take the session refuses the move before anything moves
  // (cloud/prepare.ts readyHostCast); readyHostHome below checks again.
  const { readyHostCast } = await import("../cloud/prepare.js");
  host = await withReservation(host);
  await readyHostCast(host, host.address, (m) => console.error(`  ${m}`), { session: sessionId });
  const move = await pushSession(sessionId, host);
  ensureRemoteClaudeReady(host, move.remoteCwd);
  // codex's folder trust for the moved dir (its own `[projects."…"]` table:
  // a top-level dir under ~/work is not a worktree under a trusted checkout).
  const trust = ensureRemoteCodexTrust(host, move.remoteCwd);
  if (!trust.pushed) console.error(`WARNING: codex trust for ${move.remoteCwd} not written on the host (${trust.reason})`);
  refreshRemoteCredential(host);
  // The host-home steps (cloud/prepare.ts readyHostHome): the home mirror,
  // stamp-gated and honouring cloud_mirror_enabled, plus whatever the other
  // host-home features hook in there. Each is non-fatal — a moved session
  // must not be lost to a config push.
  try {
    const { readyHostHome } = await import("../cloud/prepare.js");
    // The git step already ran in pushSession, with the moved repo in hand.
    await readyHostHome(host, { onProgress: (m) => console.error(`  ${m}`), skipGit: true, session: sessionId });
  } catch (err) {
    console.error(`WARNING: host home steps failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return move;
}

/**
 * Run a one-shot prompt against the session on the remote (print mode).
 * Defaults to `acceptEdits` so a moved session can actually make code changes
 * autonomously — print mode without a permission flag silently blocks all
 * write/Bash tools (discovered in live validation).
 */
export function remotePrompt(
  host: RemoteHost,
  remoteCwd: string,
  sessionId: string,
  prompt: string,
  opts: { permissionMode?: "acceptEdits" | "bypassPermissions" | "default" } = {},
): string {
  const mode = opts.permissionMode ?? "acceptEdits";
  return ssh(
    host,
    `export PATH="$HOME/.local/bin:$PATH"; cd ${shq(remoteCwd)} && claude -p --resume ${sessionId} --permission-mode ${mode} ${shq(prompt)} --output-format json </dev/null`,
  );
}
