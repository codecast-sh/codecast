/**
 * Carrying a session's REAL working tree between machines.
 *
 * A session reparented onto another machine used to arrive as a plain `git clone`
 * of its remote: the default branch, and only work that had been pushed. Anything
 * uncommitted, committed-but-unpushed, or untracked stayed behind, and the agent
 * woke up on the wrong branch with its recent work missing (ct-38955, ct-38956).
 *
 * The fix is a snapshot built with git plumbing rather than porcelain:
 *
 *   GIT_INDEX_FILE=<temp> git read-tree HEAD && git add -A     # stage into a TEMP index
 *   git commit-tree <tree> -p HEAD -m "..."                    # dangling commit
 *   git push <remote> <snap>:refs/codecast/wip/<session>       # hidden ref
 *
 * Four properties make this the right mechanism, and each is load-bearing:
 *
 * 1. NON-DESTRUCTIVE. A temp index means the real index, branch, and working tree
 *    are never touched — the source machine cannot tell this ran. (Contrast
 *    session-move.ts's wipSnapshot(), which commits onto your real branch and
 *    leaves the junk commit there forever.)
 * 2. COMPLETE. One commit object carries uncommitted edits, untracked files, and
 *    binaries; unpushed commits ride along as ancestors of its parent. Nothing is
 *    reconstructed from tool calls, so bash-mediated and hand edits are included —
 *    the tree is ground truth, an edit log is a story about it.
 * 3. SECRETS STAY. `git add -A` respects .gitignore, and a file named like a
 *    credential goes as its commit has it, or not at all (snapshotFiles.ts).
 *    Nothing is pushed unless the remote asks a stranger to sign in
 *    (remoteReaders.ts). A secret written to another file git does not ignore (`cast vault get x > creds.json`) is caught
 *    before the push instead: knownValuesInPush reads every file the push would
 *    upload for the daemon's known values (the Vault's among them), and the
 *    daemon holds the push back while one is there.
 * 4. NEVER TOUCHES A REAL BRANCH. The snapshot goes to a hidden ref, never to
 *    refs/heads/*, so pushing a session's unpushed commits can't rewrite a shared
 *    branch or trigger CI. `git ls-remote --heads` does not list it.
 *
 * The branch name is the one fact a commit cannot carry, so it rides in the
 * snapshot's message as a trailer: the ref is then self-describing, and restoring
 * needs nothing from the database.
 */

import { PATCH_FLAGS } from "./gitPatch.js";
import { GIT_PUSH } from "./gitPush.js";
import { countingSemaphore } from "./semaphore.js";
import { execFile } from "./proc.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { heldAt } from "./fetchHold.js";
import { pushKeepingOlder, type WipPush } from "./wipKeep.js";
import { runWipPush } from "./wipPush.js";
import { remoteReaders } from "./remoteReaders.js";
import { fetchWipRef } from "./snapshotRefs.js";
import { blobHere, heldBetween, heldSpecs, treeWithHeldOf } from "./snapshotFiles.js";
import { throughLink, unsafeSyncPath } from "./cloud/syncPaths.js";
const execFileAsync = promisify(execFile);
/** Hidden ref namespace. Verified against real GitHub: the push is accepted and
 * `ls-remote --heads` does not list it. Not refs/heads/* — see property 4. */
export const WIP_REF_PREFIX = "refs/codecast/wip";
export const SNAPSHOT_HINT = "Automatic snapshots are off by default. For future turns, turn them on in Settings > Daemon > Rewind on the session's machine. Snapshots stay on that machine when the repository is public or codecast cannot confirm it is private.";
export const BRANCH_TRAILER = "codecast-branch";
export interface WipSnapshot {
  /** The snapshot commit. Its parent is the source's real HEAD. */
  sha: string;
  /** The source's real HEAD — where the destination should land. */
  base: string;
  /** Branch checked out on the source. */
  branch: string;
  /** Whether the source had uncommitted/untracked work at snapshot time. */
  dirty: boolean;
  /** Tree hash — cheap identity for "has anything changed since last time". */
  tree: string;
}

/** Where a session's snapshot lives on the remote. */
export function wipRef(conversationId: string): string {
  return `${WIP_REF_PREFIX}/${conversationId}`;
}

/**
 * Every git call here is async on purpose. This module runs inside the daemon's
 * flush loop, and both of its heavy operations block for real time: `add -A`
 * walks the entire worktree, and `push` is network-bound. A sync exec in that
 * loop is how the daemon once froze past the watchdog's 180s stale-heartbeat
 * threshold and got force-restarted mid-move.
 */
export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, stdin?: string): Promise<string> {
  try {
    return await gitOnce(cwd, args, env, stdin);
  } catch (err) {
    // A git killed mid-write leaves index.lock behind and every later write fails on it (ct-115549). Loaded only here,
    // on a failure, to keep it off the daemon's boot graph.
    const { retryAfterStaleIndexLock } = await import("./gitIndexLock.js");
    if (retryAfterStaleIndexLock(cwd, err, env)) return gitOnce(cwd, args, env, stdin);
    throw err;
  }
}

async function gitOnce(cwd: string, args: string[], env?: NodeJS.ProcessEnv, stdin?: string): Promise<string> {
  if (stdin === undefined) {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
      encoding: "utf-8",
      maxBuffer: 64 * 1024 * 1024,
      ...(env ? { env } : {}),
    });
    // NUL-delimited paths can start with whitespace.
    return args.includes("-z") ? stdout : stdout.trim();
  }
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-C", cwd, ...args], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, ...(env ? { env } : {}) }, (err, stdout) => {
      // check-ignore exits 1 when nothing matched: an answer, not a failure.
      if (err && (err as { code?: number }).code !== 1) reject(err);
      else resolve(String(stdout).trim());
    });
    // A git that exits before reading its input (a bad revision) breaks the pipe: its exit status above is the answer.
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });
}

// Per-checkout serialization still lets a burst of turn ends scan every
// worktree at once, so those take one of two slots (createTurnSnapshot's `queue`).
export const snapshotSlots = countingSemaphore(2);

/** Stage into the snapshot's private index with one stat worker. */
export async function snapshotAdd(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  await git(cwd, ["-c", "core.preloadindex=false", "-c", "index.threads=1", ...args], env);
}

export async function gitTry(cwd: string, args: string[], env?: NodeJS.ProcessEnv, stdin?: string): Promise<string | null> {
  try {
    return await git(cwd, args, env, stdin);
  } catch {
    return null;
  }
}

/**
 * Build the snapshot commit message. The branch is the only fact the commit graph
 * can't express, so it travels here — that keeps the ref self-describing, so a
 * restore never needs a database lookup to know where to land.
 */
export function buildSnapshotMessage(opts: { branch: string }): string {
  // Deliberately carries NO session id. Sessions sharing a checkout must produce
  // the IDENTICAL commit object, so git uploads it once and the siblings are
  // free ref updates. A per-session trailer made every sibling's commit unique
  // and forced one full push per session.
  return [WIP_SNAPSHOT_SUBJECT, ``, `${BRANCH_TRAILER}: ${opts.branch}`].join("\n");
}

/** The subject line of every snapshot commit: how a seeded worktree tells a snapshot start point from a plain commit. */
export const WIP_SNAPSHOT_SUBJECT = "codecast wip snapshot";

/** Read a trailer back out of a snapshot message. Returns undefined when absent
 * (an unrecognized/foreign ref must degrade, never throw). */
export function parseSnapshotTrailer(message: string, key: string): string | undefined {
  const m = message.match(new RegExp(`^${key}:[ \\t]*(.+)$`, "m"));
  return m ? m[1].trim() : undefined;
}

/**
 * What a cloud seed leaves out of the laptop tree on top of .gitignore: the
 * workspace state dirs hold per-workspace Chrome profiles (cookies),
 * worktrees hold other sessions' trees, and the setup logs are what the
 * workspace's own install wrote — nothing laptop-side writes them into
 * .git/info/exclude (only the host's reserveInputs does). Pathspec excludes
 * keep tracked content under .codecast as HEAD has it and keep the untracked
 * state out. The worktree GC snapshots with the same list, so a setup log on
 * the host never counts as host-made work, and so does every snapshot a move
 * takes on either side: a checkout's own worktrees sit inside it on both
 * machines and travel on their own.
 */
export const CLOUD_SEED_EXCLUDES = [".codecast/workspaces", ".codecast/worktrees", ".codecast/logs"];

/** The author a snapshot object carries, so it never needs the machine's. */
export const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: "codecast",
  GIT_AUTHOR_EMAIL: "codecast@localhost",
  GIT_COMMITTER_NAME: "codecast",
  GIT_COMMITTER_EMAIL: "codecast@localhost",
} as const;

/**
 * Capture the working tree as a dangling commit — the strict variant. Returns
 * null ONLY when `cwd` has no HEAD to parent onto (not a repo, or no commits);
 * every other git failure (an unreadable file, a broken GIT_DIR, a missing
 * identity) propagates with git's stderr, so a caller that promised "my
 * checkout" can fail loudly instead of quietly degrading. `opts.exclude` are
 * pathspec excludes applied to the `add -A` (the cloud seed passes
 * CLOUD_SEED_EXCLUDES). `opts.everything` takes the held files too, for a
 * backup that stays in this repository.
 *
 * Always creates a commit, even on a clean tree: the destination needs the
 * branch name and any unpushed commits regardless of dirtiness, and a uniform
 * "snapshot always has HEAD as its parent" shape removes a whole class of
 * conditional at the restore end. A clean snapshot is cheap — it reuses HEAD's
 * existing tree object.
 */
export async function createWipSnapshotStrict(cwd: string, opts: { exclude?: string[]; everything?: boolean } = {}): Promise<WipSnapshot | null> {
  const head = await gitTry(cwd, ["rev-parse", "--verify", "HEAD"]);
  if (!head) return null; // not a repo, or no commits yet
  const branch = (await gitTry(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? "HEAD";
  const tree = await snapshotTree(cwd, opts.exclude, opts);
  // Dirty is what the SNAPSHOT carries beyond HEAD, not what `git status`
  // lists: untracked content under an excluded dir never reaches the
  // destination, so it must not claim uncommitted work either.
  const dirty = tree !== (await git(cwd, ["rev-parse", `${head}^{tree}`]));

  // Sibling sessions in one checkout must produce the IDENTICAL commit object so
  // git uploads it once (see buildSnapshotMessage). Commit dates default to the
  // current second, which broke that whenever two snapshots straddled a second
  // boundary — the shas diverged and every sibling pushed its own copy. Pinning
  // both dates to HEAD's makes the snapshot a pure function of tree + parent.
  const snapshotDate = (await gitTry(cwd, ["log", "-1", "--format=%cI", head])) || "1970-01-01T00:00:00Z";

  // commit-tree writes a dangling object: no ref moves, no branch advances.
  const sha = await git(cwd, [
    "commit-tree",
    tree,
    "-p",
    head,
    "-m",
    buildSnapshotMessage({ branch }),
  ], {
    ...process.env,
    GIT_AUTHOR_DATE: snapshotDate,
    GIT_COMMITTER_DATE: snapshotDate,
    // A dangling snapshot is machinery, not authorship, so it carries a fixed
    // identity: git refuses to write a commit on a machine that configured
    // none ("Author identity unknown"), and a constant also keeps the sha the
    // same for the same tree wherever it is taken.
    ...SNAPSHOT_IDENTITY,
  });
  return { sha, base: head, branch, dirty, tree };
}

/**
 * The working tree as a tree object: `git add -A` under .gitignore (secrets
 * excluded by git itself) plus pathspec excludes for the named dirs and the
 * held files, which stay in the index as HEAD has them (snapshotFiles.ts), staged
 * into a temp index so the real .git/index — and any staged-but-uncommitted
 * change in it — is untouched. Writes only the tree (and its blobs), never a
 * commit: the worktree GC compares trees and needs nothing more.
 */
export async function snapshotTree(cwd: string, exclude: string[] = [], opts: { everything?: boolean } = {}): Promise<string> {
  const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-wip-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(indexDir, "index") };
    await git(cwd, ["read-tree", "HEAD"], env);
    const pathspecs = [".", ...exclude.map((p) => `:(exclude)${p}`), ...(opts.everything ? [] : heldSpecs({ exclude: true }))];
    await snapshotAdd(cwd, ["add", "-u", "--", ...pathspecs], env);
    const { stdout: others } = await execFileAsync("git", ["-C", cwd, "ls-files", "--others", "--exclude-standard", "-z", "--", ...pathspecs], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    // Without --directory the only entries ending in "/" are directories
    // holding a .git (a worktree or clone nested under an untracked dir).
    // Added, each becomes a gitlink: not content, and a restore can only
    // make an empty dir of it.
    const paths = others.split("\0").filter((p) => p && !p.endsWith("/")).map((p) => `${p}\0`).join("");
    if (paths) {
      const pathspec = path.join(indexDir, "paths");
      fs.writeFileSync(pathspec, paths, { mode: 0o600 });
      await snapshotAdd(cwd, ["--literal-pathspecs", "add", "-A", `--pathspec-from-file=${pathspec}`, "--pathspec-file-nul"], env);
    }
    return await git(cwd, ["write-tree"], env);
  } finally {
    try {
      fs.rmSync(indexDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * The lenient snapshot the move path and the WIP sweep use: any failure is
 * null (the caller keeps the plain clone). See createWipSnapshotStrict for
 * the recipe and its properties.
 */
export async function createWipSnapshot(cwd: string, opts: { exclude?: string[]; everything?: boolean } = {}): Promise<WipSnapshot | null> {
  try {
    return await createWipSnapshotStrict(cwd, opts);
  } catch {
    return null;
  }
}

/**
 * Git must not fetch an object a partial clone lacks: what it lacks came from
 * origin, so origin needs no copy. A git too old to know the variable ignores it.
 */
const NO_LAZY_FETCH = { GIT_NO_LAZY_FETCH: "1" };

/** Does this checkout hold only part of its history's objects, and fetch the rest on demand? */
async function isPartialClone(cwd: string): Promise<boolean> {
  return !!(await gitTry(cwd, ["config", "--get-regexp", "^(remote\\..*\\.(promisor|partialclonefilter)|extensions\\.partialclone)$"]));
}

/**
 * Push a snapshot to its hidden ref. Force, because the ref is a mailbox holding
 * only the latest state: its history is worthless and old snapshots should fall
 * out of the remote's GC. An older push still running cannot undo a newer one:
 * the remote refuses an update whose ref moved after the push read it.
 *
 * In a held repository the older snapshots are no such waste: there the push
 * keeps what it would drop under a name of its own (wipKeep.ts).
 *
 * Never to a repository that can be read without signing in, nor to one whose
 * server does not say (`staysLocal`): the hidden ref is readable by everyone
 * who can fetch the repo.
 *
 * `cannotFinish`: it ran out its limit and was ended with its children, or the
 * clone lacks objects the push needs. Trying again soon fails the same way.
 */
export async function pushWipSnapshot(
  cwd: string,
  opts: {
    remote: string;
    conversationIds: string[];
    sha: string;
    /** Identity override — the device fallback key when it is the credential
     * that works for this repo (gitIdentity.gitEnvFor). */
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    /** The question asked of the remote's server, for tests. */
    fetchImpl?: typeof fetch;
  },
): Promise<WipPush> {
  if (!opts.conversationIds.length) return { ok: true };
  const readers = await remoteReaders(cwd, opts.remote, opts.fetchImpl);
  if (readers !== "signed_in") {
    return { ok: false, staysLocal: true, error: readers === "anyone" ? "anyone can read this repository without signing in" : "could not tell whether this repository can be read without signing in" };
  }
  // With no fetching on demand, the push must learn what origin has by asking:
  // the refs origin lists may all be newer than this clone, and git would then
  // pack history whose blobs the clone never had. Nor may it send a thin pack:
  // git then reads origin's version of each changed file as a delta base, and
  // after a soft reset or a squash the clone never had those.
  const partial = await isPartialClone(cwd);
  const push = async (args: string[], refspecs: string[]): Promise<WipPush> => {
    const { code, stderr, timedOut } = await runWipPush([
      "-C", cwd,
      ...(partial ? ["-c", "push.negotiate=true"] : []),
      ...GIT_PUSH,
      ...args,
      ...(partial ? ["--no-thin"] : []),
      opts.remote,
      ...refspecs,
    ], { env: { ...(opts.env ?? process.env), ...NO_LAZY_FETCH }, timeoutMs: opts.timeoutMs });
    if (timedOut) return { ok: false, error: "push did not finish in time and was stopped", cannotFinish: true };
    if (code === 0) return { ok: true };
    const error = (stderr.replace(/^warning: lazy fetching disabled.*\n/gm, "").trim() || `git push ended with ${code ?? "a signal"}`).slice(0, 300);
    return { ok: false, error, permanent: isPermanentPushFailure(error), cannotFinish: /eof before pack header|promisor remote/.test(stderr) };
  };
  const refs = new Map(opts.conversationIds.map((id) => [id, wipRef(id)]));
  if (await heldAt(cwd)) return pushKeepingOlder(cwd, { remote: opts.remote, refs, sha: opts.sha, env: opts.env }, push);
  // One invocation carrying every session's refspec. Sessions sharing a
  // checkout share the snapshot commit (the message has no per-session
  // trailer), so this is a single object upload plus N cheap ref updates —
  // one network round trip instead of N. On this machine that is ~50 sessions
  // collapsing to 6 repos.
  return push(["--force"], [...refs.values()].map((ref) => `${opts.sha}:${ref}`));
}

/** A file a push would upload larger than this is not read for known values: a credential sits in a config file, not a dump. */
const SCAN_MAX_BYTES = 1024 * 1024;
/** How much blob content one cat-file call hands back. */
const SCAN_BATCH_BYTES = 32 * 1024 * 1024;

/**
 * The files holding a known secret value that a push of `sha` would upload:
 * every blob reachable from it and not from `exclude` (the snapshot's base,
 * the last snapshot pushed), so each earlier turn's tree in the chain counts,
 * not only the tip's. Text blobs up to SCAN_MAX_BYTES are read and handed to
 * `find` (knownValueNames), which names the values it sees. The result holds
 * paths and secret names, never a value.
 *
 * A blob a partial clone lacks is skipped, not fetched: it came from origin.
 */
export async function knownValuesInPush(
  cwd: string,
  sha: string,
  exclude: string[],
  find: (text: string) => string[],
): Promise<Array<{ path: string; names: string[] }>> {
  const pathOf = new Map<string, string>();
  for (const line of (await git(cwd, ["rev-list", "--objects", "--missing=allow-any", "--ignore-missing", sha, "--not", ...exclude])).split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0 && line.length > space + 1) pathOf.set(line.slice(0, space), line.slice(space + 1));
  }
  if (!pathOf.size) return [];
  const batches: string[][] = [[]];
  let batchBytes = 0;
  for (const row of (await git(cwd, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], undefined, [...pathOf.keys()].join("\n") + "\n")).split("\n")) {
    const [id, type, size] = row.split(" ");
    if (type !== "blob" || !(Number(size) <= SCAN_MAX_BYTES)) continue;
    if (batchBytes + Number(size) > SCAN_BATCH_BYTES) {
      batches.push([]);
      batchBytes = 0;
    }
    batches[batches.length - 1]!.push(id!);
    batchBytes += Number(size);
  }
  const found: Array<{ path: string; names: string[] }> = [];
  for (const ids of batches) {
    if (!ids.length) continue;
    const out = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile("git", ["-C", cwd, "cat-file", "--batch"], { encoding: "buffer", maxBuffer: SCAN_BATCH_BYTES * 2 }, (err, stdout) => (err ? reject(err) : resolve(stdout as Buffer)));
      child.stdin?.end(ids.join("\n") + "\n");
    });
    // Each object: "<id> blob <size>\n", its bytes, "\n".
    for (let at = 0; at < out.length;) {
      const eol = out.indexOf(0x0a, at);
      const [id, , size] = out.subarray(at, eol).toString("utf-8").split(" ");
      const body = out.subarray(eol + 1, eol + 1 + Number(size));
      at = eol + 1 + Number(size) + 1;
      if (body.subarray(0, 8000).includes(0)) continue; // binary, as git judges it
      const names = find(body.toString("utf-8"));
      if (names.length) found.push({ path: pathOf.get(id!)!, names });
    }
  }
  return found;
}

/**
 * Is this push failure worth retrying?
 *
 * A session's repo is whatever the agent happened to be working in, which is
 * often one the user can READ but not WRITE (a public repo they cloned, a repo
 * whose access was revoked). That never becomes pushable by waiting, so retrying
 * it every pass buys nothing and costs a failed network call per session forever.
 * Network/transient errors are the opposite — those must keep retrying, since the
 * whole point is that a snapshot exists when the laptop closes.
 */
export function isPermanentPushFailure(stderr: string): boolean {
  const s = stderr.toLowerCase();
  return (
    s.includes("permission to") ||
    s.includes("permission denied") ||
    s.includes("repository not found") ||
    s.includes("does not appear to be a git repository") ||
    s.includes("access denied") ||
    s.includes("authentication failed") ||
    s.includes("forbidden") ||
    s.includes("read-only") ||
    // GitHub's refusal of a push over a deploy key added without write
    // access: "The key you are authenticating with has been marked as read only."
    s.includes("read only")
  );
}

export interface RestoreResult {
  branch: string;
  base: string;
  /** True when the source had uncommitted work and it was reproduced here. */
  appliedWork: boolean;
  /** Set when the tree couldn't be materialized; the checkout still landed on base. */
  applyError?: string;
}

/** A snapshot that is there, or may be, and was left where it is: the clone is untouched. */
export interface NotRestored extends Partial<Record<keyof RestoreResult, undefined>> {
  notRestored: string;
  /** What went wrong, for this machine's log only: it can name a path. */
  detail?: string;
}

/** Asks again after each pause while `unclear`, so one lost answer does not decide. */
async function askAgain<T>(ask: () => Promise<T>, unclear: (answer: T) => boolean, pausesMs: readonly number[]): Promise<T> {
  let answer = await ask();
  for (const ms of pausesMs) {
    if (!unclear(answer)) break;
    await new Promise((done) => setTimeout(done, ms));
    answer = await ask();
  }
  return answer;
}

/**
 * Reproduce the source's working tree in `cwd` from its pushed snapshot.
 *
 * Lands on the source's branch at its real HEAD (fixing "a clone gives you the
 * default branch"), then reproduces the uncommitted delta as UNCOMMITTED work, so
 * the agent finds its changes as it left them rather than silently committed.
 *
 * Done with plumbing rather than a patch:
 *
 *   git checkout -B <branch> <base>   # land on the source's branch @ its real HEAD
 *   git read-tree -u --reset <snap>   # worktree + index := snapshot tree
 *   git reset --mixed <base>          # index := base; worktree KEEPS the work
 *
 * The index rewind is what leaves the tree dirty in exactly the source's shape.
 * No patch is ever serialized, which matters more than it sounds: `git diff`/`git
 * apply` round-tripping mangles binary files (base85) and is sensitive to a
 * trailing newline, and it silently mishandles deletions. read-tree moves trees
 * natively — git already does this better than a patch can.
 *
 * Returns null when no snapshot exists for the session (the normal case for a
 * source on an older CLI), or when anyone can read the repository: only a
 * remote that asks for a sign-in gets new ones (pushWipSnapshot), so one found
 * there is old, and restoring it would put the clone behind work pushed since.
 * The caller keeps the plain clone.
 *
 * Without a clear answer from the remote, asked a few times, or when a step
 * here fails, it says so (`notRestored`), so the caller can tell the person.
 * It never throws.
 */
export async function restoreWipSnapshot(cwd: string, opts: RestoreOptions): Promise<RestoreResult | NotRestored | null> {
  try {
    return await restoreFromRemote(cwd, opts);
  } catch (e) {
    return { notRestored: "restoring it failed on this machine", detail: (e as Error)?.message ?? String(e) };
  }
}

type RestoreOptions = { remote: string; conversationId: string; /** The question asked of the remote's server, and the pauses before it is asked again, for tests. */ fetchImpl?: typeof fetch; pausesMs?: readonly number[] };

async function restoreFromRemote(cwd: string, opts: RestoreOptions): Promise<RestoreResult | NotRestored | null> {
  const ref = wipRef(opts.conversationId);
  const pauses = opts.pausesMs ?? [2_000, 5_000];
  const listed = await askAgain(() => gitTry(cwd, ["ls-remote", opts.remote, ref]), (a) => a === null, pauses);
  if (listed === null) return { notRestored: "the remote did not answer, so whether it holds a snapshot of that work is not known" };
  if (!listed.trim()) return null;
  const readers = await askAgain(() => remoteReaders(cwd, opts.remote, opts.fetchImpl), (a) => a === "unknown", pauses);
  if (readers === "anyone") return null;
  if (readers !== "signed_in") return { notRestored: `the remote holds a snapshot of it at ${ref}, but did not say whether it still takes new ones, so this one may be old` };
  // Fetch into the same ref name locally so the object is reachable and named.
  if ((await askAgain(() => fetchWipRef(cwd, opts.remote, opts.conversationId).then(() => true, () => false), (a) => !a, pauses)) === false) {
    return { notRestored: `the remote holds a snapshot of it at ${ref}, but it could not be fetched` };
  }

  const sha = await gitTry(cwd, ["rev-parse", ref]);

  const message = sha && (await gitTry(cwd, ["show", "-s", "--format=%B", sha]));
  const branch = message && parseSnapshotTrailer(message, BRANCH_TRAILER);
  const base = await gitTry(cwd, ["rev-parse", `${sha}^`]);
  if (!sha || !branch || !base) return { notRestored: `what the remote holds at ${ref} could not be read as a snapshot` }; // leave the clone alone

  // -B: create or reset the branch to the source's HEAD. Safe because this is a
  // fresh reparent checkout, not a tree anyone is working in.
  try {
    await git(cwd, ["checkout", "-B", branch, base]);
  } catch (e) {
    return { notRestored: `the remote holds a snapshot of it at ${ref}, but its branch could not be checked out here`, detail: (e as Error)?.message ?? String(e) };
  }

  // Same tree as base = the source was clean. Nothing to reproduce, and skipping
  // the rewrite keeps a clean checkout untouched.
  const snapTree = await gitTry(cwd, ["rev-parse", `${sha}^{tree}`]);
  const baseTree = await gitTry(cwd, ["rev-parse", `${base}^{tree}`]);
  if (!snapTree || snapTree === baseTree) return { branch, base, appliedWork: false };
  try {
    await git(cwd, ["read-tree", "-u", "--reset", sha]); // adds, edits AND deletes
    await git(cwd, ["reset", "-q", "--mixed", base]); // index back to base; worktree keeps work
    return { branch, base, appliedWork: true };
  } catch (e) {
    // The checkout still landed on the right branch/commit, so the session is
    // usable; the caller reports that the uncommitted delta didn't make it.
    const err = e as { stderr?: string | Buffer; message?: string };
    try {
      await git(cwd, ["reset", "-q", "--hard", base]); // don't leave a half-written tree
    } catch {}
    return {
      branch,
      base,
      appliedWork: false,
      applyError: (err.stderr?.toString() || err.message || String(e)).slice(0, 300),
    };
  }
}

/** The name of the repo's default remote, or null when it has none. */
export async function defaultRemote(cwd: string): Promise<string | null> {
  const out = await gitTry(cwd, ["remote"]);
  return out?.split("\n")[0]?.trim() || null;
}

/**
 * createWipSnapshot as a POSIX shell one-liner, for a machine reachable only over
 * SSH — it runs whatever codecast version it happens to have (often older, or a
 * compiled binary), so we cannot call our own code there. Writes the snapshot to
 * `ref` and echoes its sha.
 *
 * This duplicates createWipSnapshot's recipe in another language, which is worth
 * naming: keep the two in step. The `-m` pair reproduces buildSnapshotMessage
 * exactly (commit-tree joins paragraphs with a blank line). The identity is passed
 * inline because a bundle-cloned remote may have no user.* config.
 */
/**
 * snapshotTree in shell: the working tree as a tree id, staged into the index
 * file `index` (a shell word), printed on stdout. The whole checkout whatever
 * folder of it the shell is in, under .gitignore, minus the `exclude` dirs and
 * with the held files as HEAD has them.
 * Tracked files and untracked ones are staged apart for the same reason as
 * there: `git add -A` with an exclude pathspec that names an ignored folder
 * refuses with "paths are ignored" (git 2.43).
 */
export function snapshotTreeShell(index: string, exclude: readonly string[] = []): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const spec = [":/", ...[...exclude.map((p) => `:(top,exclude)${p}`), ...heldSpecs({ exclude: true })].map(q)].join(" ");
  const env = `GIT_INDEX_FILE="${index}"`;
  // An empty list must add nothing: `git add --pathspec-from-file` given no paths adds everything.
  return `${env} git read-tree HEAD && ${env} git add -u -- ${spec} && L=$(mktemp) && ${env} git ls-files -z --others --exclude-standard -- ${spec} > "$L"` +
    ` && { [ ! -s "$L" ] || ${env} git --literal-pathspecs add --pathspec-from-file="$L" --pathspec-file-nul; } && rm -f "$L" && ${env} git write-tree`;
}

export function remoteSnapshotScript(opts: { cwd: string; ref: string; exclude?: string[] }): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  return [
    `cd ${q(opts.cwd)}`,
    `IDX=$(mktemp)`,
    `TREE=$(${snapshotTreeShell("$IDX", opts.exclude)})`,
    `BR=$(git rev-parse --abbrev-ref HEAD)`,
    // Same date pinning as createWipSnapshot, for the same reason: the commit
    // must be a pure function of tree + parent, not of the second it ran in.
    `DT=$(git log -1 --format=%cI HEAD)`,
    `SNAP=$(GIT_AUTHOR_DATE="$DT" GIT_COMMITTER_DATE="$DT" ` +
      `git -c user.email=codecast@local -c user.name=codecast commit-tree "$TREE" -p HEAD ` +
      `-m ${q("codecast wip snapshot")} -m "${BRANCH_TRAILER}: $BR")`,
    `rm -f "$IDX"`,
    `git update-ref ${q(opts.ref)} "$SNAP"`,
    `echo "$SNAP"`,
  ].join(" && ");
}

export type ApplyResult =
  /** `kept`: held files the host's commits changed and this folder keeps as it has them. */
  | { ok: true; base: string; branch?: string; appliedWork: boolean; conflicts: string[]; kept: string[] }
  | { ok: false; reason: string };

export const isWipSnapshotMessage = (message: string) => message.startsWith(WIP_SNAPSHOT_SUBJECT) && parseSnapshotTrailer(message, BRANCH_TRAILER) !== null;

/**
 * Return protected paths already matching the snapshot, or a refusal if the
 * move would overwrite one. Git ignores these paths or their names suggest
 * credentials. Other untracked files go through `mergeDiffering`.
 */
async function keptHere(cwd: string, start: string, snap: string, skip: readonly string[], finalMatches?: ReadonlySet<string>): Promise<Set<string> | string> {
  // Loaded only here, to keep them off the daemon's boot graph.
  const [{ ADDED_ARGS, fileIdentity, inTheWay, onlyThereReason, parseAdded }, { isCredentialFilePath }] = await Promise.all([import("./remote/onlyHere.js"), import("./secretPatterns.js")]);
  const reason = (rel: string) => onlyThereReason(rel, `this machine, in ${cwd}`);
  const added = parseAdded(await git(cwd, [...ADDED_ARGS, start, snap]));
  for (const rel of skip) added.files.delete(rel);
  const there = [...added.files.keys(), ...added.folders].filter((rel) => {
    try { return !!fs.lstatSync(path.join(cwd, rel)); } catch { return false; } // not there, or below something that is a file here
  });
  if (!there.length) return new Set<string>();
  const list = async (...which: string[]) => {
    const found: string[] = [];
    for (let i = 0; i < there.length; i += 500) found.push(...(await git(cwd, ["--literal-pathspecs", "ls-files", "-z", "--others", ...which, "--", ...there.slice(i, i + 500)])).split("\0").filter(Boolean));
    return found;
  };
  const ignored = new Set(await list("--ignored", "--exclude-standard"));
  const { same, lost } = inTheWay(added, (await list()).filter((rel) => ignored.has(rel) || isCredentialFilePath(rel)));
  if (lost.length) return reason(lost[0]!);
  for (const rel of same) {
    if (finalMatches && !finalMatches.has(rel)) return reason(rel);
    const st = fs.lstatSync(path.join(cwd, rel), { throwIfNoEntry: false });
    const link = st?.isSymbolicLink();
    if (!link && !st?.isFile()) return reason(rel);
    const blob = link ? blobHere(cwd, rel) : await gitTry(cwd, ["hash-object", "--no-filters", "--", rel]);
    if (!blob || fileIdentity(link ? "120000" : "100644", blob) !== added.files.get(rel)) return reason(rel);
  }
  return new Set(same);
}

/**
 * Bring a session's work home from an already-fetched snapshot of the host
 * (`snapRef`: the host's tree, parented on the host's HEAD).
 *
 * The folder it lands in is often shared: other sessions keep editing it while
 * this one was away, and its branch may have moved on. So the host's work comes
 * back as a CHANGE, never as a replacement tree:
 *
 *  - The change is everything the host did since it was handed this session:
 *    `start` (the commit the move pushed) to the snapshot. Without `start`, it is
 *    the newest wip snapshot or locally known commit on the host's first-parent
 *    history.
 *  - Host commits on top of a real local commit fast-forward the branch, but only
 *    when git can do it without touching anyone's uncommitted edits; otherwise
 *    they arrive as uncommitted changes like the rest.
 *  - The change is applied with a three-way merge onto the working tree as it is
 *    now. Overlapping edits are left as conflict markers and named in
 *    `conflicts`; nothing is reset, and the branch never lands on a wip snapshot.
 *  - A held file (snapshotFiles.ts) changes only as the host's commits change
 *    it: one that only `start` holds is not a file the host deleted. One that
 *    either side deleted and the other changed stays as it is here (`kept`).
 */
export async function applySnapshotFastForward(
  cwd: string,
  snapRef: string,
  opts: { start?: string; skip?: readonly string[] } = {},
): Promise<ApplyResult> {
  const snap = await gitTry(cwd, ["rev-parse", snapRef]);
  const hostHead = await gitTry(cwd, ["rev-parse", `${snapRef}^`]);
  if (!snap || !hostHead) return { ok: false, reason: `no usable snapshot at ${snapRef}` };
  const head = await gitTry(cwd, ["rev-parse", "HEAD"]);
  if (!head) return { ok: false, reason: "local worktree has no HEAD" };
  const branch = parseSnapshotTrailer((await gitTry(cwd, ["show", "-s", "--format=%B", snap])) ?? "", BRANCH_TRAILER);
  let start = opts.start && (await gitTry(cwd, ["cat-file", "-e", `${opts.start}^{commit}`])) !== null ? opts.start : undefined;
  if (!start) {
    for (const c of ((await gitTry(cwd, ["rev-list", "--first-parent", "--max-count=200", hostHead])) ?? "").split("\n").filter(Boolean)) {
      const message = (await gitTry(cwd, ["show", "-s", "--format=%B", c])) ?? "";
      if (isWipSnapshotMessage(message) || (await gitTry(cwd, ["merge-base", "--is-ancestor", c, head])) !== null) { start = c; break; }
    }
  }
  if (!start) return { ok: false, reason: "cannot tell where the host's work began; nothing was changed here" };
  // The host named these paths, and the merge below writes to them without git's own check.
  const named = await gitTry(cwd, ["diff", "--name-only", "-z", start, snap]);
  if (named === null || named.split("\0").some((rel) => rel && unsafeSyncPath(rel))) return { ok: false, reason: "the host's changes name a path that is git's own or outside this folder; nothing was changed here" };
  const matches = await keptHere(cwd, start, snap, opts.skip ?? []);
  if (typeof matches === "string") return { ok: false, reason: matches };
  // Real host commits on a real local tip: keep them as commits when that is a clean fast-forward.
  let from = start;
  const startIsWip = isWipSnapshotMessage((await gitTry(cwd, ["show", "-s", "--format=%B", start])) ?? "");
  // Even an identical file would become tracked and then be deleted if only the commit held it.
  if (!startIsWip && hostHead !== start && head === start && typeof (await keptHere(cwd, start, hostHead, [], matches)) !== "string"
    && (await gitTry(cwd, ["merge", "--ff-only", "-q", hostHead])) !== null) {
    from = hostHead;
  }
  const base = from;
  if (startIsWip) {
    try { from = await treeWithHeldOf(cwd, start, `${start}^`); } catch { return { ok: false, reason: "the start of the host's work could not be read; nothing was changed here" }; }
  }
  // A file the host created that this folder already has (ignored or untracked
  // here) is not a change git can apply: the same bytes are already done, and
  // different bytes are merged by hand into conflict markers.
  // `skip`: paths that are this folder's own on the host too (the config
  // mirror's copies of its instruction files); they never come back.
  const settled: string[] = [...(opts.skip ?? []), ...matches];
  const differing: string[] = [];
  const kept: string[] = [];
  for (const rel of ((await gitTry(cwd, ["diff", "--name-only", "-z", "--diff-filter=A", from, snap])) ?? "").split("\0").filter(Boolean)) {
    if (settled.includes(rel)) continue;
    if (!fs.existsSync(path.join(cwd, rel))) continue;
    settled.push(rel);
    // Behind a link the bytes are some other file's: never merged into.
    if (throughLink(cwd, rel)) {
      if (!fs.lstatSync(path.join(cwd, rel)).isSymbolicLink() || blobHere(cwd, rel) !== (await gitTry(cwd, ["rev-parse", `${snap}:${rel}`]))) kept.push(rel);
      continue;
    }
    if ((await gitTry(cwd, ["hash-object", "--", rel])) !== (await gitTry(cwd, ["rev-parse", `${snap}:${rel}`]))) differing.push(rel);
  }
  // An edit or a deletion of a held file here never went to the host, so its commits do not start from it: a patch
  // that deletes the file, or edits one that is gone, would be refused whole.
  try {
    for (const c of await heldBetween(cwd, from, snap)) {
      if (settled.includes(c.path) || c.was === "-") continue;
      const st = fs.lstatSync(path.join(cwd, c.path), { throwIfNoEntry: false });
      const here = (st?.isSymbolicLink() ? blobHere(cwd, c.path) : st && (await gitTry(cwd, ["hash-object", "--", c.path]))) || "-";
      const done = here === c.now && (here === "-" || c.mode === c.wasMode);
      if (!done && (here === c.was || (here !== "-" && c.now !== "-"))) continue;
      settled.push(c.path);
      if (!done) kept.push(c.path);
    }
  } catch { return { ok: false, reason: "the host's changes could not be read; nothing was changed here" }; }
  // Run only once the rest has landed, so a refusal still changes nothing.
  const mergeDiffering = async (): Promise<string[]> => {
    for (const rel of differing) {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-back-"));
      const theirs = path.join(scratch, "theirs");
      const empty = path.join(scratch, "base");
      try {
        fs.writeFileSync(theirs, (await execFileAsync("git", ["-C", cwd, "show", `${snap}:${rel}`], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 })).stdout as Buffer, { mode: 0o600 });
        fs.writeFileSync(empty, "", { mode: 0o600 });
        try { await execFileAsync("git", ["merge-file", "-L", "here", "-L", "empty", "-L", "host", path.join(cwd, rel), empty, theirs]); } catch { /* exit >0: conflicts written */ }
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
    return differing;
  };
  const patch = await execFileAsync("git", ["-C", cwd, "diff", ...PATCH_FLAGS, "--full-index", from, snap, "--", ".", ...settled.map((rel) => `:(exclude,top,literal)${rel}`)], { encoding: "buffer", maxBuffer: 1024 * 1024 * 1024 })
    .then((r) => r.stdout as Buffer, () => null);
  if (!patch) return { ok: false, reason: "the host's changes could not be read; nothing was changed here" };
  if (!patch.length) return { ok: true, base, branch, appliedWork: differing.length > 0, conflicts: await mergeDiffering(), kept };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-back-"));
  try {
    const file = path.join(scratch, "patch");
    fs.writeFileSync(file, patch, { mode: 0o600 });
    if ((await gitTry(cwd, ["apply", "--whitespace=nowarn", file])) !== null) {
      return { ok: true, base, branch, appliedWork: true, conflicts: await mergeDiffering(), kept };
    }
    // Overlaps with what changed here meanwhile: merge them. --3way works through
    // the index, so the touched paths are unstaged again afterwards.
    const touched = ((await gitTry(cwd, ["diff", "--name-only", from, snap])) ?? "").split("\n").filter((rel) => rel && !settled.includes(rel));
    // The index must hold what is on disk now for those paths, or --3way refuses them.
    const tracked = new Set(((await gitTry(cwd, ["ls-files", "--", ...touched])) ?? "").split("\n").filter(Boolean));
    const present = touched.filter((p) => tracked.has(p) || fs.existsSync(path.join(cwd, p)));
    if (present.length) await gitTry(cwd, ["add", "-A", "--", ...present]);
    let threeWay = true;
    try { await git(cwd, ["apply", "--3way", "--whitespace=nowarn", file]); } catch { threeWay = false; }
    const conflicts = ((await gitTry(cwd, ["diff", "--name-only", "--diff-filter=U"])) ?? "").split("\n").filter(Boolean);
    if (touched.length) await gitTry(cwd, ["reset", "-q", "--", ...touched]);
    if (!threeWay && conflicts.length === 0) {
      return { ok: false, reason: "the host's changes do not apply to this folder as it is now; nothing was changed here" };
    }
    return { ok: true, base, branch, appliedWork: true, conflicts: [...(await mergeDiffering()), ...conflicts], kept };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
