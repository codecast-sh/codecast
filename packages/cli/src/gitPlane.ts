/**
 * Git-plane health: keep every repo with live sessions anchored to a REAL origin,
 * continuously, on every machine.
 *
 * The failure class this kills (measured on m1, 2026-08-02): a machine whose
 * repo was bootstrapped from a transport artifact — a git bundle under /tmp —
 * keeps that artifact as `origin` forever. The file dies, and from then on the
 * machine lives in a frozen fiction: origin/main is weeks stale, `git status`
 * reports hundreds of phantom "ahead" commits, ancestry-gated deploys reason
 * against dead history, and the wip-snapshot loop reads the dead path as a
 * permanent push failure and silently retires work sync for every session in
 * the repo. Nothing alerts, because nothing was watching the git plane itself.
 *
 * Three duties per repo, in one bounded sweep:
 *
 *   1. REPAIR — an origin that is a local path or file:// URL is a transport
 *      leftover, never a rendezvous. When any of the repo's conversations
 *      knows the real remote URL (the server records it at session start),
 *      point origin there. Idempotent; logged; reported upstream so retired
 *      wip pushes resurrect.
 *   2. FRESHNESS — fetch origin on a cadence, so origin/<branch> is a fact
 *      about the world rather than about the last time someone ran fetch.
 *      Once per repository however many worktrees it has, in the background
 *      when it is slow, and with a growing wait after a download that failed.
 *      Recovery from a failing fetch is reported upstream (same resurrect).
 *   3. MEASURE — ahead/behind vs upstream, published with the device
 *      heartbeat so drift is visible in the UI instead of discovered during
 *      an incident.
 *
 * Everything is best-effort and async: this runs inside the daemon's flush
 * loop, where a blocking git call once froze the daemon past the watchdog's
 * stale-heartbeat threshold (see wipSnapshot.ts).
 */

import { execFile } from "./proc.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { extractRepoFromRemoteUrl } from "@codecast/shared/contracts";
import { githubRepo } from "./cloud/gitOrigin.js";
import { fetchRemote, gitCommonDir, waitAtMost } from "./gitFetch.js";
import { fetchHold, noteHoldSeen, refreshOwnReservation, RESERVATION_READ_LIMIT_MS, SPARING_FETCH } from "./workspace/ownReservation.js";
import { planPrune } from "./workspace/goneNames.js";
import {
  deviceKeyEnv,
  gitEnvFor,
  identityFor,
  isGitAuthError,
  isSshRemote,
  recordIdentity,
} from "./gitIdentity.js";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 30_000;
/** Fetch each repo at most this often — freshness, not load. */
const FETCH_INTERVAL_MS = 10 * 60_000;
/** How long a sweep waits for a fetch it started. A slower one goes on, and a later sweep reports it. */
const FETCH_WAIT_MS = 10_000;
/** The wait after a fetch that spent a download and failed, doubled by each further one. */
const RETRY_FIRST_MS = 5 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;
/** Concurrent repos per sweep; fetches are network-bound and gentle. */
const SWEEP_CONCURRENCY = 3;
/** How many swept checkouts a heartbeat carries; which, and what comes beside them, is gitPlaneReport.ts's to say. */
export const GIT_PLANE_REPORT_CAP = 20;

/** One repo's git-plane state, as published with the device heartbeat. */
export interface RepoPlaneState {
  root: string;
  origin?: string;
  /** False when origin is missing or is a local-path/file:// transport leftover. */
  origin_ok: boolean;
  /** Whether the last fetch within the cadence window succeeded; absent = not yet tried. */
  fetch_ok?: boolean;
  ahead?: number;
  behind?: number;
  branch?: string;
  fetched_at?: number;
  /** Previous origin value when this sweep rewrote it. */
  repaired_from?: string;
  /** True when fetch fails with an AUTH error even after trying the device
   * key: the machine needs to be granted access to the remote. The web
   * devices page turns this into a guided grant card. */
  needs_access?: boolean;
  /** "device" when the per-device fallback key is the identity that works
   * for this repo (gitIdentity.ts); absent = the user's own credentials. */
  identity?: "device";
  error?: string;
}

export interface GitPlaneRepo {
  root: string;
  /** Conversations running in this repo — the repair source and resurrect scope. */
  conversationIds: string[];
}

export interface GitPlaneDeps {
  /** Server-recorded remote URL for a conversation (conversations.git_remote_url). */
  resolveCanonical: (conversationId: string) => Promise<string | undefined>;
  /** Origin was repaired, or a failing fetch recovered: the repo's remote is
   * usable again, so retired per-conversation push state should be dropped. */
  onRemoteUsable: (root: string, conversationIds: string[]) => void;
  /** Mint (or return) the device's fallback git key when a fetch hits an auth
   * wall (gitIdentity.ensureDeviceGitKey bound to the device label). Absent =
   * no fallback identity; auth failures surface as needs_access directly. */
  mintDeviceKey?: () => Promise<string | undefined>;
  /** How long the sweep waits for a fetch, how long a fetch may run, and how long it may stand still. Set by tests. */
  fetchWaitMs?: number;
  fetchIdleMs?: number;
  fetchLimitMs?: number;
  /** Read this machine's reservation from the server, at most every ten minutes (workspace/ownReservation.ts). Set by tests. */
  refreshReservation?: () => Promise<void>;
  log: (line: string) => void;
}

/** A URL usable as a rendezvous: reachable from other machines, not a file on this one. */
export function isRendezvousUrl(url: string | undefined): url is string {
  if (!url) return false;
  return !url.startsWith("/") && !url.startsWith("file://") && !url.startsWith(".");
}

/** `git -C cwd <args>`, its output as git wrote it (porcelain's leading spaces kept). Throws git's failure. */
export async function gitRaw(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    ...(env ? { env } : {}),
  });
  return stdout;
}

/** `git -C cwd <args>`, its output trimmed. Throws git's failure. */
export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await gitRaw(cwd, args, env)).trim();
}

/** `git -C cwd <args>`, or undefined when it failed. */
export async function gitTry(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return await git(cwd, args);
  } catch {
    return undefined;
  }
}

/** cwd -> repo toplevel (or null for non-repos). Session cwds are stable, so
 * one git call per cwd for the daemon's lifetime. */
const repoRootCache = new Map<string, string | null>();

/** The repo toplevel containing `cwd`, or null when it isn't inside a git repo. */
export async function repoRootFor(cwd: string): Promise<string | null> {
  const cached = repoRootCache.get(cwd);
  if (cached !== undefined) return cached;
  const root = (await gitTry(cwd, ["rev-parse", "--show-toplevel"])) || null;
  repoRootCache.set(cwd, root);
  return root;
}

/** The GitHub repository a checkout's origin is (`https://github.com/owner/name`), read locally; null when it has none. */
export async function githubOriginAt(dir: string): Promise<string | null> {
  const repo = githubRepo(await gitTry(dir, ["config", "--get", "remote.origin.url"]));
  return repo ? `https://github.com/${repo}` : null;
}

/** How long a caller waits for a checkout's origin. The read itself goes on, and the next pass has its answer. */
const ORIGIN_WAIT_MS = 5_000;
/** checkout -> the git directory its repository's worktrees share. */
const commonDirs = new Map<string, string>();
/** Per shared git directory: origin's address as last read, at which mtime of its config, and the read under way. */
const originUrls = new Map<string, { mtimeMs?: number; url: string | null; reading?: Promise<void> }>();

/** `owner/name` of the checkout's GitHub origin, or null (originUrlOf). */
export async function originRepositoryOf(root: string, waitMs?: number): Promise<string | null> {
  return extractRepoFromRemoteUrl(await originUrlOf(root, waitMs));
}

/**
 * The address of the checkout's origin, or null. For what asks every minute about every checkout: git runs only when
 * the config, which worktrees share, has changed since the last read. A read that fails or takes too long leaves the
 * last known address and is tried again at the next ask.
 */
export async function originUrlOf(root: string, waitMs = ORIGIN_WAIT_MS): Promise<string | null> {
  const dir = commonDirs.get(root) ?? await waitAtMost(gitCommonDir(root).then((d) => { if (d) commonDirs.set(root, d); return d; }), waitMs);
  if (!dir) return null;
  let known = originUrls.get(dir);
  if (!known) originUrls.set(dir, known = { url: null });
  const mtimeMs = await fs.promises.stat(path.join(dir, "config")).then((s) => s.mtimeMs, () => undefined);
  if (mtimeMs === undefined) commonDirs.delete(root); // moved or gone: found again at the next ask
  else if (mtimeMs !== known.mtimeMs) {
    known.reading ??= readOriginUrl(root).then((url) => {
      if (url !== undefined) Object.assign(known, { mtimeMs, url });
    }).finally(() => { known.reading = undefined; });
    await waitAtMost(known.reading, waitMs);
  }
  return known.url;
}

/** Origin's address, null when there is no origin, undefined when git did not say. */
async function readOriginUrl(root: string): Promise<string | null | undefined> {
  try {
    return (await git(root, ["remote", "get-url", "origin"])) || null;
  } catch (e) {
    return (e as { code?: unknown }).code === 2 ? null : undefined; // git's exit for "No such remote"
  }
}

/**
 * The entries `git status --porcelain -z` names: "XY path", NUL-separated,
 * where a rename or copy adds its original path as the next entry (skipped:
 * each entry is the path as it is now).
 */
export function porcelainEntries(out: string): Array<{ status: string; path: string }> {
  const entries = out.split("\0");
  const found: Array<{ status: string; path: string }> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    found.push({ status: entry.slice(0, 2), path: entry.slice(3) });
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return found;
}

/** What the sweeps know of one repository's origin, shared by its worktrees. */
interface OriginState {
  origin: string;
  /** Last successful fetch (cadence gate). */
  fetchedAt?: number;
  /** Outcome of the last finished fetch. */
  ok?: boolean;
  error?: string;
  needsAccess?: boolean;
  /** The device key is the identity that works. */
  device?: boolean;
  /** No fetch before this, after a download that failed; `retryMs` is the wait that set it. */
  retryAt?: number;
  retryMs?: number;
  /** The fetch under way: the sweep that started it, and that sweep's bounded wait for it. */
  running?: { sweep: number; waited: Promise<unknown> };
}

/** git common dir -> its origin's state. */
const origins = new Map<string, OriginState>();
/** root -> whether its last known fetch succeeded (recovery detection). */
const lastFetchOk = new Map<string, boolean>();
/** root + branch of each name a held fetch could not take, said once. */
const clashesSaid = new Set<string>();

/** Test hook: forget cadence/recovery/root-cache state. */
export function resetGitPlaneState(): void {
  origins.clear();
  lastFetchOk.clear();
  repoRootCache.clear();
  commonDirs.clear();
  originUrls.clear();
  clashesSaid.clear();
}

/**
 * What a sparing fetch's failure says when it is nothing but new branches that found a kept name in their way, or null.
 * Without --prune a name gone from origin stays, and a new one under it, or over it, has no place (x and x/y): git takes
 * every other ref and fails. Read in git's own words (LC_ALL=C), in both of its wordings: before 2.51 a "cannot lock
 * ref" line per branch; from 2.51 on, the hint about `git remote prune` for the first and a "refname conflict" line for
 * each further one. The names found, and "" for a clash git named no branch for; any other line makes it a failure.
 */
export function nameClashes(stderr: string): string[] | null {
  const names: string[] = [];
  let hint = false;
  for (const line of stderr.split("\n").map((l) => l.trimEnd()).filter(Boolean)) {
    const locked = /^error: cannot lock ref 'refs\/remotes\/origin\/(.+)': 'refs\/remotes\/origin\/.+' exists; cannot create 'refs\/remotes\/origin\/.+'$/.exec(line);
    const conflict = /^error: fetching ref refs\/remotes\/origin\/(.+) failed: refname conflict$/.exec(line);
    if (locked || conflict) names.push((locked ?? conflict)![1]!);
    else if (/^error: some local refs could not be updated; try running$|^ 'git remote prune origin' to remove any old, conflicting branches$/.test(line)) hint = true;
    else if (!/^ ! \[new branch\] .* \(unable to update local ref\)$/.test(line)) return null;
  }
  // Before 2.51 the hint only sums up the named lines; from 2.51 on it stands for a clash of its own.
  if (hint && !stderr.includes("error: cannot lock ref")) names.push("");
  return names.length ? [...new Set(names)] : null;
}

/**
 * One fetch of a repository's origin. Identity ladder: the user's own
 * credentials first (or whichever identity already proved itself here), then,
 * only on an AUTH wall and only for SSH remotes, the device fallback key. A
 * device-key success is remembered so pushes ride the same identity; a
 * device-key failure means the machine simply hasn't been granted access yet,
 * which is the web card's job, not an error loop's.
 */
async function fetchOrigin(root: string, commonDir: string, st: OriginState, deps: GitPlaneDeps, now: number, hold: "held" | "unknown" | null): Promise<void> {
  const began = Date.now();
  // After a hold, the names origin dropped meanwhile are saved before the first prune (workspace/goneNames.ts).
  const plan = hold ? null : await planPrune(root, commonDir, { log: deps.log, env: st.device ? deviceKeyEnv() : gitEnvFor(root) });
  const sparing = !plan?.prune;
  const args = ["origin", "--quiet", ...(sparing ? SPARING_FETCH.args : ["--prune"])];
  const fetch = (env?: NodeJS.ProcessEnv) => fetchRemote(root, args, {
    env: sparing ? { ...(env ?? process.env), ...SPARING_FETCH.env } : env, limitMs: deps.fetchLimitMs, idleMs: deps.fetchIdleMs, ...(sparing ? { config: SPARING_FETCH.config } : {}),
  });
  let res = await fetch(st.device ? deviceKeyEnv() : gitEnvFor(root));
  let denied = false;
  if (!res.ok && isGitAuthError(res.stderr)) {
    denied = true;
    // Mint the key even when it can't help this remote (https): the web
    // card needs a pubkey to offer, and the user may switch the remote.
    const pubkey = await deps.mintDeviceKey?.();
    if (pubkey && isSshRemote(st.origin) && !st.device && identityFor(root) !== "device") {
      res = await fetch(deviceKeyEnv());
      // Received means let in: a download that then failed says nothing about access.
      if (res.ok || res.received) {
        denied = false;
        st.device = true;
        deps.log(`[GITPLANE] device key is the working identity for ${root}`);
      }
    }
  }
  // Whether it succeeded or not: git prunes before it downloads.
  if (plan?.prune) await plan.after();
  // A held machine keeps vanished names, and a new branch beside one is left for later: every other ref came.
  const clashes = sparing && !res.ok ? nameClashes(res.stderr) : null;
  if (clashes) {
    // Git from 2.51 on names no branch for the first clash: then one line for the repository, without asking origin.
    for (const [key, what] of clashes.map((n) => [n, n ? `origin/${n}` : "a new branch on origin"]).filter(([n]) => !clashesSaid.has(`${root}\0${n}`))) {
      clashesSaid.add(`${root}\0${key}`);
      deps.log(`[GITPLANE] ${what} not fetched in ${root}: a name kept on this held machine is in its way`);
    }
    res = { ...res, ok: true };
  }
  st.ok = res.ok;
  st.error = res.ok ? undefined : res.stderr.slice(0, 200);
  st.needsAccess = denied;
  st.retryAt = undefined;
  if (res.ok) {
    st.fetchedAt = now;
    st.retryMs = undefined;
    return;
  }
  // The wait is there to spare downloads. A fetch that got no further than asking (offline, refused, no access, a
  // connection that died) cost nothing, and what stopped it can end any minute, so the next sweep asks again.
  if (!res.received) return;
  st.retryMs = Math.min(st.retryMs ? st.retryMs * 2 : RETRY_FIRST_MS, RETRY_MAX_MS);
  st.retryAt = now + (Date.now() - began) + st.retryMs;
  deps.log(`[GITPLANE] download failed in ${root} (${st.error}); next try in ${Math.round(st.retryMs / 60_000)}m`);
}

async function sweepRepo(repo: GitPlaneRepo, deps: GitPlaneDeps, now: number): Promise<RepoPlaneState> {
  const state: RepoPlaneState = { root: repo.root, origin_ok: false };

  let origin = await gitTry(repo.root, ["remote", "get-url", "origin"]);
  state.origin = origin || undefined;

  // REPAIR: transport leftovers (and missing origins) get the real URL when any
  // conversation in the repo knows it. First usable answer wins — they all name
  // the same repo or the sessions wouldn't share a checkout.
  if (!isRendezvousUrl(origin)) {
    for (const conversationId of repo.conversationIds) {
      const canonical = await deps.resolveCanonical(conversationId).catch(() => undefined);
      if (!isRendezvousUrl(canonical)) continue;
      const setOk = origin
        ? await gitTry(repo.root, ["remote", "set-url", "origin", canonical])
        : await gitTry(repo.root, ["remote", "add", "origin", canonical]);
      if (setOk === undefined && (await gitTry(repo.root, ["remote", "get-url", "origin"])) !== canonical) continue;
      deps.log(`[GITPLANE] repaired origin in ${repo.root}: ${origin || "(none)"} -> ${canonical}`);
      state.repaired_from = origin || "(none)";
      origin = canonical;
      state.origin = canonical;
      deps.onRemoteUsable(repo.root, repo.conversationIds);
      break;
    }
  }
  state.origin_ok = isRendezvousUrl(origin);
  if (!state.origin_ok) return state;

  // FRESHNESS: fetch on the cadence (or at once after the origin changed, by a
  // repair or by hand: what the old one answered says nothing about the new).
  const common = await gitCommonDir(repo.root);
  const dir = common ?? repo.root;
  let st = origins.get(dir);
  if (!st || st.origin !== origin) origins.set(dir, (st = { origin: origin! }));
  const at = st;
  // A machine kept for its records fetches nothing: no error, and fetched_at stays at the last real fetch.
  const hold = fetchHold(repo.root, common);
  if (hold === "records" || hold === "held") noteHoldSeen(hold, dir);
  if (hold === "records") {
    state.fetched_at = at.fetchedAt;
    if (at.ok) state.fetch_ok = true;
    return measure(repo, state);
  }
  if (!at.running && now - (at.fetchedAt ?? 0) >= FETCH_INTERVAL_MS && now >= (at.retryAt ?? 0)) {
    const run = fetchOrigin(repo.root, dir, at, deps, now, hold)
      .catch((e) => { at.ok = false; at.error = String((e as Error)?.message ?? e).slice(0, 200); })
      .finally(() => { at.running = undefined; });
    at.running = { sweep: now, waited: waitAtMost(run, deps.fetchWaitMs ?? FETCH_WAIT_MS) };
  }
  // Only the sweep that started a fetch waits for it, all its worktrees together.
  if (at.running?.sweep === now) await at.running.waited;
  state.fetched_at = at.fetchedAt;
  state.fetch_ok = at.ok;
  state.error = at.error;
  state.needs_access = at.needsAccess || undefined;
  if (at.device) recordIdentity(repo.root, "device");
  if (identityFor(repo.root) === "device") state.identity = "device";
  if (at.ok && lastFetchOk.get(repo.root) === false) {
    deps.log(`[GITPLANE] fetch recovered for ${repo.root}`);
    deps.onRemoteUsable(repo.root, repo.conversationIds);
  }
  if (at.ok !== undefined) lastFetchOk.set(repo.root, at.ok);
  return measure(repo, state);
}

async function measure(repo: GitPlaneRepo, state: RepoPlaneState): Promise<RepoPlaneState> {
  // MEASURE: ahead/behind vs the branch's upstream, falling back to the
  // remote's default branch. Absent counts mean "not measurable", not zero.
  state.branch = await gitTry(repo.root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  let base = await gitTry(repo.root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  if (!base) {
    const head = await gitTry(repo.root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    base = head || undefined;
  }
  if (base) {
    const counts = await gitTry(repo.root, ["rev-list", "--left-right", "--count", `HEAD...${base}`]);
    const m = counts?.match(/^(\d+)\s+(\d+)$/);
    if (m) {
      state.ahead = Number(m[1]);
      state.behind = Number(m[2]);
    }
  }
  return state;
}

/**
 * One pass over every repo that currently hosts sessions. Never throws; a repo
 * whose git calls all fail simply reports origin_ok=false with the error.
 * Answers busiest first: the checkouts with the most conversations lead.
 */
export async function sweepGitPlane(
  repos: GitPlaneRepo[],
  deps: GitPlaneDeps,
  now: number = Date.now(),
): Promise<RepoPlaneState[]> {
  // Before the first fetch after a start too, and never longer than one try.
  await waitAtMost((deps.refreshReservation ?? (() => refreshOwnReservation({ log: deps.log })))().catch(() => {}), RESERVATION_READ_LIMIT_MS);
  repos = [...repos].sort((a, b) => b.conversationIds.length - a.conversationIds.length);
  const results: RepoPlaneState[] = new Array(repos.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(SWEEP_CONCURRENCY, repos.length) }, async () => {
    while (i < repos.length) {
      const at = i++;
      const repo = repos[at];
      try {
        results[at] = await sweepRepo(repo, deps, now);
      } catch (e) {
        results[at] = { root: repo.root, origin_ok: false, error: (e as Error)?.message?.slice(0, 200) };
      }
    }
  });
  await Promise.all(workers);
  return results;
}
