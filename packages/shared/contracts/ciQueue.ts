// Which commits codecast's CI pool queues (ci_leases, ct-103161), whoever notices them: the pool hosts' daemon tick
// (packages/cli/src/ciPoolHost.ts), which reads main's first-parent history from its mirror, and GitHub's push and
// pull_request webhooks (convex githubWebhooks.ts), which reach codecast while every pool host is asleep. Both
// queue through this file, and ciLeases.enqueue is idempotent, so the two paths never double a run.
//
// The rules: a push to the pool's branch queues each first-parent commit it brought, oldest first, each with its
// first parent as `before` (squash and rebase merges land one commit per push, and pushes seconds apart fall inside
// one poll), at most QUEUE_CAP. A push that creates the branch, or rewrites it (forced), queues its head alone with
// no `before`: GitHub's CI then has no diff base and runs every job. A deleted branch queues nothing. A pull request
// into the pool's branch queues its head when opened, pushed to (synchronize) or reopened, unless it comes from a
// fork: a fork's code never runs on the pool, which holds the repository's secrets.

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

/** The branch a push moved (`refs/heads/<branch>`), or null for a tag or anything else. */
export function pushedBranch(ref: string): string | null {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

/** The pull request actions that give the pool a new head to run. */
export const PR_QUEUE_ACTIONS = new Set(["opened", "synchronize", "reopened"]);

/** A pull request's head to queue, or why it is not queued. */
export function pullRequestQueue(o: { action: string; repository: string; headRepository: string | null; baseRef: string; headSha: string; headRef: string; branch: string }): { commit: QueuedCommit; landing: string } | { skip: string } {
  if (!PR_QUEUE_ACTIONS.has(o.action)) return { skip: `action ${o.action} brings no new head` };
  if (o.baseRef !== o.branch) return { skip: `targets ${o.baseRef}, not ${o.branch}` };
  if (!o.headRepository || o.headRepository.toLowerCase() !== o.repository.toLowerCase()) return { skip: "from a fork: its code never runs on the pool" };
  if (!SHA.test(o.headSha.toLowerCase())) return { skip: "no head sha" };
  return { commit: { sha: o.headSha.toLowerCase() }, landing: o.headRef };
}
