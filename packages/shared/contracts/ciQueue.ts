// Which commits codecast's CI pool queues (ci_leases, ct-103161), whoever notices them: the pool hosts' daemon tick
// (packages/cli/src/ciPoolHost.ts), which reads main's first-parent history from its mirror; GitHub's push and
// pull_request webhooks (convex githubWebhooks.ts), which reach codecast while every pool host is asleep; and for
// codecast's own pool the controller's look at main every minute (convex ciPool.ts watchMain), for a webhook that was
// lost. All queue through this file, and queueing a known sha does nothing, so they never double a run. Apart from them,
// `cast ci request` (ciLeases.request) is a member asking for one commit, a landing candidate's or main's.
//
// The rules: a push to the pool's branch queues each first-parent commit it brought, oldest first, each with its
// first parent as `before` (squash and rebase merges land one commit per push, and pushes seconds apart fall inside
// one poll), at most QUEUE_CAP. A push that creates the branch, or rewrites it (forced), queues its head alone with
// no `before`: GitHub's CI then has no diff base and runs every job. A deleted branch queues nothing. A pull request
// into the pool's branch queues its head when opened, pushed to (synchronize) or reopened. A pool host runs what it
// claims with the repository's secrets and caches, so a fork's head is queued only when people who may already push to
// the repository put it forward (forkHeadRefusal): the fork is its author's own, and GitHub says both the author and
// whoever sent the delivery have write access.

export const QUEUE_CAP = 50;
const ZERO = /^0{40}$/;
const SHA = /^[0-9a-f]{40}$/;

export type QueuedCommit = { sha: string; before?: string };

/**
 * The commits a move of the branch from `before` to `after` queues. `chain` is the first-parent commits in
 * before..after, oldest first: the tick reads them with `git rev-list --first-parent`; a push payload lists them in
 * order, and on a branch kept flat (rebase and squash merges only) that list is the first-parent chain.
 * `parentOf` gives a commit's first parent where the caller can read it; otherwise each commit's parent is the one
 * before it in the chain, and the first one's is `before`.
 */
export function pushQueue(o: { before: string | null; after: string; chain: string[]; forced?: boolean; parentOf?: (sha: string) => string | null; cap?: number }): QueuedCommit[] {
  const after = o.after.toLowerCase();
  if (!SHA.test(after) || ZERO.test(after)) return [];
  const before = o.before && SHA.test(o.before.toLowerCase()) && !ZERO.test(o.before) ? o.before.toLowerCase() : null;
  if (!before || o.forced) return [{ sha: after }];
  const chain = o.chain.map((s) => s.toLowerCase()).filter((s) => SHA.test(s));
  if (!chain.length || chain[chain.length - 1] !== after) chain.push(after);
  const all = chain.map((sha, i) => {
    const parent = o.parentOf ? o.parentOf(sha) : (i === 0 ? before : chain[i - 1]!);
    return parent ? { sha, before: parent.toLowerCase() } : { sha };
  });
  return all.slice(-(o.cap ?? QUEUE_CAP));
}

/**
 * The queued leases a host should run, as GitHub runs only a push's newest commit and cancels the runs a newer push
 * supersedes. A queued main commit is left out when a newer queued main commit names it as its `before`, or when a
 * widened main lease, running or queued again (its host was reclaimed, or gave it back), already stands in for it: a run
 * that took over the queued commits below it (ciLeases widenBelow) keeps its commit's own `parent` and diffs from
 * `before`, so every queued commit from its parent down to there is that lease's, superseded once its run gives a
 * verdict. A lease that ends without one (refused, infra) stops covering them, and they come back. Pull request heads
 * and landing candidates are always kept.
 */
export function queueHeads<L extends { sha: string; before?: string | null; parent?: string | null; event?: string | null; status: string }>(
  queued: readonly L[],
  running: ReadonlyArray<{ before?: string | null; parent?: string | null; event?: string | null }> = [],
): L[] {
  const isMainQueued = (l: L) => (l.event ?? "push") === "push" && l.status === "queued";
  const main = new Map(queued.filter(isMainQueued).map((l) => [l.sha, l]));
  const covered = new Set([...main.values()].map((l) => l.before).filter((b): b is string => !!b));
  for (const r of [...running, ...main.values()]) {
    if ((r.event ?? "push") !== "push" || !r.parent) continue;
    let sha: string | null | undefined = r.parent;
    for (let i = 0; sha && sha !== r.before && i < 100; i++) {
      const below = main.get(sha);
      if (!below) break;
      covered.add(sha);
      sha = below.before;
    }
  }
  return queued.filter((l) => !(isMainQueued(l) && covered.has(l.sha)));
}

/** The branch a push moved (`refs/heads/<branch>`), or null for a tag or anything else. */
export function pushedBranch(ref: string): string | null {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

/** The pull request actions that give the pool a new head to run. */
export const PR_QUEUE_ACTIONS = new Set(["opened", "synchronize", "reopened"]);

/** A pull request's head to queue (`fork`: only once forkHeadRefusal clears its people), or why it is not queued. */
export function pullRequestQueue(o: { action: string; repository: string; headRepository: string | null; baseRef: string; headSha: string; headRef: string; branch: string }): { commit: QueuedCommit; landing: string; fork: boolean } | { skip: string } {
  if (!PR_QUEUE_ACTIONS.has(o.action)) return { skip: `action ${o.action} brings no new head` };
  if (o.baseRef !== o.branch) return { skip: `targets ${o.baseRef}, not ${o.branch}` };
  if (!SHA.test(o.headSha.toLowerCase())) return { skip: "no head sha" };
  return { commit: { sha: o.headSha.toLowerCase() }, landing: o.headRef, fork: o.headRepository?.toLowerCase() !== o.repository.toLowerCase() };
}

/** What GitHub answered for one person's access to the repository (`collaborators/<login>/permission`), or null when it did not answer. */
export type RepoPermission = "admin" | "write" | "read" | "none" | null;

/**
 * Why a fork's head may not run on the pool, or null when it may. A `synchronize` names in `sender` who pushed the head.
 * An `opened` names who opened the pull request: whoever wrote its commits, a writer putting them forward vouches for
 * them, as one pushing them to a branch here would. A `reopened` vouches for nothing: the head may have moved, by
 * anyone the fork's owner let in, since it was last looked at, so it waits for the next push. A fork someone other than the author owns is refused for the same reason: its owner
 * can push to it. A permission GitHub did not give is no permission.
 */
export function forkHeadRefusal(o: { action: string; headOwner: string | null; author: string | null; authorPermission: RepoPermission; senderPermission: RepoPermission }): string | null {
  const writes = (p: RepoPermission) => p === "admin" || p === "write";
  if (!o.author || !o.headOwner || o.headOwner.toLowerCase() !== o.author.toLowerCase()) return "the fork is not its author's own";
  if (o.action === "reopened") return "it was reopened; push a commit to run it";
  if (o.authorPermission === null || o.senderPermission === null) return "GitHub did not confirm write access";
  if (!writes(o.authorPermission)) return "its author has no write access";
  if (!writes(o.senderPermission)) return "whoever pushed it has no write access";
  return null;
}

/** A lease not heartbeated for this long is its dead host's no longer: the next claim takes it over. */
export const LEASE_TTL_MS = 2 * 60_000;
/** A sha whose run died this many times is not taken over again: it ends as infra, for a person to look at. */
export const MAX_ATTEMPTS = 3;
/** How many runs one host of a pool holds at once, by repository: its .codecast/ci.toml's runs_per_host, which a test
 *  holds this to. The server refuses more whatever the host counts, and takes back a job its host shows no run for
 *  (NO_RUN_MS). Only a pool named here is held to either: another's hosts may not record their runs as `cast ci run` does. */
export const POOL_RUNS_PER_HOST: Record<string, number> = { "codecast-sh/codecast": 1 };
/** How long a host may hold a job with no run to show for it: a healthy one shows its run 5 to 8 seconds after it
 *  claims, and codecast-ci-od-1 held three landings for up to 14 minutes on 2026-12-29, alive all along. */
export const NO_RUN_MS = 90_000;
/** How long a host that lost a job that way gets no other, unless a run of it shows before: long enough for the pool to
 *  stop it (ciPool.ts) and for a restart to have mended it. */
export const BENCH_MS = 10 * 60_000;

export type RequestStatus = { status: "requested" | "in_progress" | "completed"; conclusion: string | null };

/**
 * Where a requested run stands, from its lease, as `cast ci show` reports it before the verdict is recorded: waiting
 * for a host (queued, or its holder died with attempts left), running, or finished. A sha whose run died
 * MAX_ATTEMPTS times is finished as infra even before the next claim marks it so.
 */
export function requestStatus(r: { status: string; heartbeat_at?: number | null; attempts: number; conclusion?: string | null }, now: number): RequestStatus {
  if (r.status === "done") return { status: "completed", conclusion: r.conclusion ?? null };
  if (r.status !== "running") return { status: "requested", conclusion: null };
  if ((r.heartbeat_at ?? 0) >= now - LEASE_TTL_MS) return { status: "in_progress", conclusion: null };
  return r.attempts >= MAX_ATTEMPTS ? { status: "completed", conclusion: "infra" } : { status: "requested", conclusion: null };
}
